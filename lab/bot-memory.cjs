'use strict';

// User-confirmed long-term memory, scoped to the local master profile or a verified project.
const crypto = require('node:crypto');
const { transact, newId, invalidateCheckpoints } = require('./bot-history-sqlite.cjs');

const OWNER = 'master';
const MAX_CONTENT = 512;
const MAX_TOPIC = 80;
const DRAFT_TTL_MS = 10 * 60 * 1000;
const SECRET_RE = /(?:^|\s)(?:api[ _-]?key|access[ _-]?token|refresh[ _-]?token|password|secret|cookie|authorization)\s*[:=]\s*\S+|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|Bearer\s+[A-Za-z0-9._-]{12,})\b/i;

function memoryError(code, message, details) {
  const error = new Error(message);
  error.code = code;
  if (details) error.details = details;
  return error;
}

function normalizeContent(raw) {
  const content = String(raw ?? '').replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').trim();
  if (!content) throw memoryError('MEMORY_INVALID', '记忆内容不能为空。');
  if (content.length > MAX_CONTENT) throw memoryError('MEMORY_TOO_LONG', `单条记忆不能超过 ${MAX_CONTENT} 个字符。`);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(content)) throw memoryError('MEMORY_INVALID', '记忆内容包含不可保存的控制字符。');
  if (SECRET_RE.test(content) || /(?:token|密码|口令)\s*[：:=]\s*\S{6,}/.test(content)) {
    throw memoryError('MEMORY_SECRET', '为避免保存凭据，这条内容不能作为长期记忆保存。');
  }
  return content;
}

function normalizeTopic(raw) {
  const input = String(raw ?? '');
  if (/[\r\n\t\u0000-\u001f]/.test(input)) throw memoryError('MEMORY_INVALID', '记忆主题不能包含换行或控制字符。');
  const topic = input.trim().toLowerCase().replace(/\s+/g, ' ').slice(0, MAX_TOPIC);
  if (!topic) throw memoryError('MEMORY_INVALID', '请填写记忆主题。');
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._:/#-]*$/u.test(topic)) throw memoryError('MEMORY_INVALID', '记忆主题仅支持短文字、数字、点、下划线、连字符和斜线。');
  return topic;
}

function normalizeExpiry(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const at = new Date(raw);
  if (!Number.isFinite(at.getTime())) throw memoryError('MEMORY_INVALID', '记忆有效期格式无效。');
  return at.toISOString();
}

function serialize(row) {
  const expired = row.state === 'active' && row.expires_at && Date.parse(row.expires_at) <= Date.now();
  return {
    id: row.id,
    scopeKind: row.scope_kind,
    scopeId: row.scope_kind === 'personal' ? '' : row.scope_id,
    topicKey: row.topic_key,
    content: row.content,
    state: expired ? 'expired' : row.state,
    version: Number(row.version),
    sourceMessageId: row.source_message_id || null,
    sourceVersion: Number(row.source_version || 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at || null,
  };
}

function createBotMemoryService({ historyFacade, isProject = null, onChange = null } = {}) {
  if (!historyFacade) throw new Error('记忆服务需要本地历史库。');
  const drafts = new Map();
  const operations = new Map();

  function db() {
    const store = historyFacade.getCurrentStore?.();
    if (!store || store.kind !== 'sqlite' || typeof store.getDatabase !== 'function') {
      throw memoryError('MEMORY_STORE_UNAVAILABLE', '请先在 Bot 设置中完成本地记忆库升级，再使用长期记忆。');
    }
    return store.getDatabase();
  }

  function emit() {
    try { onChange?.({ type: 'memory_changed', revision: nextRevision() }); } catch { /* isolate UI */ }
  }

  function nextRevision() {
    const handle = db();
    const row = handle.prepare("SELECT value FROM meta WHERE key = 'memoryRevision'").get();
    const next = Number(row?.value || 0) + 1;
    handle.prepare("INSERT INTO meta(key, value) VALUES ('memoryRevision', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(next));
    return next;
  }

  function getRevision() {
    try {
      const row = db().prepare("SELECT value FROM meta WHERE key = 'memoryRevision'").get();
      return Number(row?.value || 0);
    } catch { return 0; }
  }

  function validateScope({ scopeKind, scopeId, projectId }) {
    const requested = scopeKind || (projectId ? 'project' : 'personal');
    const kind = requested === 'personal' ? 'personal' : (requested === 'project' ? 'project' : '');
    if (!kind) throw memoryError('MEMORY_INVALID', '记忆适用范围无效。');
    if (kind === 'personal') return { scopeKind: 'personal', scopeId: OWNER };
    const id = String(scopeId || projectId || '').trim();
    if (!id) throw memoryError('MEMORY_INVALID', '项目记忆需要已核验的项目。');
    if (typeof isProject === 'function' && !isProject(id)) throw memoryError('MEMORY_PROJECT_INVALID', '该项目不存在或不可用。');
    return { scopeKind: 'project', scopeId: id };
  }

  function validateSource(sourceMessageId, sessionId) {
    if (!sourceMessageId) return null;
    const row = db().prepare('SELECT * FROM messages WHERE message_id = ? AND scope_kind = ?')
      .get(String(sourceMessageId), 'desktop');
    if (!row || row.role !== 'user') throw memoryError('MEMORY_SOURCE_INVALID', '只能关联你本人发送的消息作为来源。');
    if (sessionId && row.scope_id !== sessionId) throw memoryError('MEMORY_SOURCE_INVALID', '来源消息不属于当前对话。');
    const session = db().prepare('SELECT generation FROM sessions WHERE id = ?').get(row.scope_id);
    if (!session || Number(session.generation) !== Number(row.generation)) throw memoryError('MEMORY_SOURCE_INVALID', '来源对话已更新，请重新选择。');
    if (Number(row.replay_blocked) === 1) throw memoryError('MEMORY_SOURCE_INVALID', '该消息已失效或被删除，不能作为来源。');
    return row;
  }

  function findCurrent(scope, topicKey) {
    return db().prepare(`SELECT * FROM memories WHERE owner_scope = ? AND scope_kind = ? AND scope_id = ? AND topic_key = ?`)
      .get(OWNER, scope.scopeKind, scope.scopeId, topicKey) || null;
  }

  function findById(id) {
    return db().prepare('SELECT * FROM memories WHERE id = ? AND owner_scope = ?').get(String(id), OWNER) || null;
  }

  function purgeExpiredForRead() {
    const now = new Date().toISOString();
    const expired = db().prepare("SELECT id, version FROM memories WHERE owner_scope = ? AND state = 'active' AND expires_at IS NOT NULL AND expires_at <= ?").all(OWNER, now);
    if (!expired.length) return;
    transact(db(), () => {
      for (const row of expired) {
        db().prepare("UPDATE memories SET state = 'expired', version = version + 1, updated_at = ? WHERE id = ? AND version = ?")
          .run(now, row.id, row.version);
      }
    });
  }

  function list({ projectId = null, includeInactive = true, readOnly = false } = {}) {
    if (!readOnly) purgeExpiredForRead();
    const rows = db().prepare(`SELECT * FROM memories WHERE owner_scope = ? AND state != 'forgotten'
      AND (scope_kind = 'personal' OR (? IS NOT NULL AND scope_kind = 'project' AND scope_id = ?))
      ORDER BY CASE scope_kind WHEN 'project' THEN 0 ELSE 1 END, updated_at DESC, id DESC`)
      .all(OWNER, projectId || null, projectId || null);
    return {
      revision: getRevision(),
      memories: rows.filter(row => includeInactive || serialize(row).state === 'active').map(serialize),
    };
  }

  function contextEntries({ scopeKind, projectId, includePersonal = true } = {}) {
    try { db(); } catch { return []; }
    if (scopeKind !== 'project' && scopeKind !== 'projectOnly') {
      return includePersonal && scopeKind !== 'remote'
        ? list({ includeInactive: false, readOnly: true }).memories.filter(item => item.scopeKind === 'personal')
        : [];
    }
    if (!projectId) return [];
    const active = list({ projectId, includeInactive: false, readOnly: true }).memories
      .filter(item => item.state === 'active');
    const byTopic = new Map();
    for (const item of active) {
      if (item.scopeKind === 'personal') {
        if (!includePersonal && scopeKind !== 'project') continue;
        const previous = byTopic.get(item.topicKey);
        if (!previous || previous.scopeKind !== 'project') byTopic.set(item.topicKey, item);
      } else {
        byTopic.set(item.topicKey, item);
      }
    }
    return Array.from(byTopic.values()).sort((a, b) => (a.scopeKind === b.scopeKind ? b.updatedAt.localeCompare(a.updatedAt) : (a.scopeKind === 'project' ? -1 : 1)));
  }

  function sanitizeDraft(input = {}) {
    const id = input.id ? String(input.id) : null;
    let action = ['create', 'update', 'disable', 'enable', 'forget'].includes(input.action) ? input.action : null;
    if (id && !action) action = 'update';
    if (!action) action = 'create';
    if (!id && !['create'].includes(action)) throw memoryError('MEMORY_INVALID', '该操作缺少记忆标识。');
    let existing = null;
    let scope = null;
    let expectedVersion = input.expectedVersion === undefined ? null : Number(input.expectedVersion);
    if (id) {
      existing = findById(id);
      if (!existing) throw memoryError('MEMORY_NOT_FOUND', '未找到该记忆，可能已被删除。');
      if (expectedVersion === null || !Number.isFinite(expectedVersion)) {
        throw memoryError('MEMORY_VERSION_REQUIRED', '缺少记忆版本，请刷新列表后再修改。', { current: serialize(existing) });
      }
      if (expectedVersion !== Number(existing.version)) throw memoryError('MEMORY_CONFLICT', '记忆已被其他窗口修改，请重新查看。', { current: serialize(existing) });
      if (action === 'enable' && existing.state === 'forgotten') throw memoryError('MEMORY_FORGOTTEN', '已忘记的记忆不能恢复，请重新确认保存。');
      scope = { scopeKind: existing.scope_kind, scopeId: existing.scope_id };
    } else {
      scope = validateScope(input);
    }
    const needsContent = ['create', 'update'].includes(action);
    const topicKey = needsContent ? normalizeTopic(input.topicKey ?? existing?.topic_key) : (existing?.topic_key || '');
    const content = needsContent ? normalizeContent(input.content ?? existing?.content) : (existing?.content || '');
    const memoryExpiresAt = needsContent ? normalizeExpiry(Object.hasOwn(input, 'expiresAt') ? input.expiresAt : existing?.expires_at) : (existing?.expires_at || null);
    if (needsContent && memoryExpiresAt && Date.parse(memoryExpiresAt) <= Date.now()) throw memoryError('MEMORY_INVALID', '有效期需晚于当前时间。');
    if (action === 'create') {
      const current = findCurrent(scope, topicKey);
      if (current && current.state !== 'forgotten') {
        if (current.state === 'active' && current.content === content && (current.expires_at || null) === memoryExpiresAt) {
          return { noop: true, memory: serialize(current) };
        }
        if (input.confirmReplace !== true) throw memoryError('MEMORY_CONFLICT', '相同范围已有同一主题的记忆。请先查看差异并确认替换。', { current: serialize(current) });
        if (input.expectedVersion === undefined || input.expectedVersion === null || Number(input.expectedVersion) !== Number(current.version)) {
          throw memoryError('MEMORY_CONFLICT', '记忆已被其他窗口修改，请确认你看到的最新版本后再替换。', { current: serialize(current) });
        }
        existing = current;
        action = 'update';
        expectedVersion = Number(current.version);
      }
    }
    if (action === 'update' && existing && existing.state === 'forgotten') throw memoryError('MEMORY_FORGOTTEN', '已忘记的记忆不能恢复，请重新确认保存。');
    const source = validateSource(input.sourceMessageId, input.sessionId);
    const expiry = needsContent ? memoryExpiresAt : (existing?.expires_at || null);
    const now = Date.now();
    return {
      action, targetId: existing?.id || null, scopeKind: scope.scopeKind, projectId: scope.scopeKind === 'project' ? scope.scopeId : '',
      topicKey, content, expiresAt: expiry, expectedVersion,
      sourceMessageId: source?.message_id || null, sourceSessionId: source?.scope_id || null,
      removeSource: input.removeSource === true, noop: false,
      draftTtlAt: now + DRAFT_TTL_MS,
    };
  }

  function prepare(input = {}) {
    db();
    purgeExpiredForRead();
    const draft = sanitizeDraft(input);
    if (draft.noop) return { status: 'unchanged', memory: draft.memory };
    const windowKey = String(input.windowKey || 'default-window');
    const draftId = newId('mdraft');
    const pendingExpiresAt = Date.now() + DRAFT_TTL_MS;
    while (drafts.size >= 64) drafts.delete(drafts.keys().next().value);
    drafts.set(draftId, { ...draft, draftId, windowKey, sessionId: input.sessionId || null, _draftExpiresAt: pendingExpiresAt });
    return {
      status: 'prepared', draftId, action: draft.action, scopeKind: draft.scopeKind,
      projectId: draft.projectId, topicKey: draft.topicKey, content: draft.content,
      expiresAt: draft.expiresAt, expectedVersion: draft.expectedVersion,
      sourceMessageId: draft.sourceMessageId, removeSource: draft.removeSource,
      draftExpiresAt: new Date(pendingExpiresAt).toISOString(),
    };
  }

  function blockSource(database, messageId, removeSource) {
    if (!messageId) return;
    const row = database.prepare('SELECT message_id, scope_kind, scope_id, request_id FROM messages WHERE message_id = ?').get(messageId);
    if (!row) return;
    if (row.scope_kind === 'desktop') {
      database.prepare('UPDATE checkpoints SET invalidated = 1 WHERE session_id = ? AND invalidated = 0')
        .run(row.scope_id);
    }
    if (removeSource) {
      const targets = row.request_id
        ? database.prepare('SELECT message_id FROM messages WHERE scope_kind = ? AND scope_id = ? AND request_id = ?').all(row.scope_kind, row.scope_id, row.request_id)
        : [{ message_id: messageId }];
      for (const target of targets) {
        database.prepare("DELETE FROM source_links WHERE source_kind = 'message' AND source_id = ?").run(target.message_id);
      }
      if (row.request_id) {
        database.prepare('DELETE FROM messages WHERE scope_kind = ? AND scope_id = ? AND request_id = ?').run(row.scope_kind, row.scope_id, row.request_id);
      } else database.prepare('DELETE FROM messages WHERE message_id = ?').run(messageId);
      return;
    }
    database.prepare('UPDATE messages SET replay_blocked = 1 WHERE message_id = ?').run(messageId);
    if (row.request_id) {
      database.prepare('UPDATE messages SET replay_blocked = 1 WHERE scope_kind = ? AND scope_id = ? AND request_id = ?')
        .run(row.scope_kind, row.scope_id, row.request_id);
    }
  }

  function commit({ draftId, windowKey = 'default-window', operationId } = {}) {
    if (!draftId) throw memoryError('MEMORY_DRAFT_MISSING', '缺少待确认的记忆变更。');
    const draftKey = operationId ? `${String(windowKey)}:${String(operationId).slice(0, 120)}` : null;
    if (draftKey && operations.has(draftKey)) return operations.get(draftKey);
    const draft = drafts.get(String(draftId));
    if (!draft) throw memoryError('MEMORY_DRAFT_EXPIRED', '确认草稿已使用或已过期，请重新确认。');
    if (draft.windowKey !== windowKey) throw memoryError('MEMORY_WINDOW_INVALID', '确认草稿不属于当前窗口。');
    if (draft._draftExpiresAt <= Date.now()) {
      drafts.delete(String(draftId));
      throw memoryError('MEMORY_DRAFT_EXPIRED', '确认草稿已过期，请重新确认。');
    }
    drafts.delete(String(draftId));
    const database = db();
    if (draft.sessionId) {
      const session = database.prepare('SELECT generation FROM sessions WHERE id = ?').get(draft.sessionId);
      if (!session) throw memoryError('MEMORY_SESSION_INVALID', '当前对话已不存在。');
      if (draft.sourceSessionId && draft.sourceSessionId !== draft.sessionId) throw memoryError('MEMORY_SOURCE_INVALID', '来源不属于当前对话。');
    }
    let result;
    transact(database, () => {
      const stamp = new Date().toISOString();
      let rowId = draft.targetId;
      if (draft.action === 'create') {
        if (findCurrent({ scopeKind: draft.scopeKind, scopeId: draft.scopeKind === 'personal' ? OWNER : draft.projectId }, draft.topicKey)) throw memoryError('MEMORY_CONFLICT', '同一主题的记忆刚刚被保存，请重新查看。');
        rowId = newId('mem');
        database.prepare(`INSERT INTO memories(id, owner_scope, scope_kind, scope_id, topic_key, content,
          source_message_id, source_version, state, version, created_at, updated_at, expires_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', 1, ?, ?, ?)`).run(
          rowId, OWNER, draft.scopeKind, draft.scopeKind === 'personal' ? OWNER : draft.projectId,
          draft.topicKey, draft.content, draft.sourceMessageId, draft.sourceMessageId ? 1 : 0, stamp, stamp, draft.expiresAt,
        );
      } else {
        const current = findById(rowId);
        if (!current) throw memoryError('MEMORY_NOT_FOUND', '该记忆已不存在。');
        if (Number(current.version) !== Number(draft.expectedVersion)) {
          throw memoryError('MEMORY_CONFLICT', '记忆已被其他窗口修改，请重新查看。', { current: serialize(current) });
        }
        const nextVersion = Number(current.version) + 1;
        if (draft.action === 'forget') {
          database.prepare(`UPDATE memories SET state = 'forgotten', content = '', topic_key = ?, source_message_id = NULL,
            source_version = 0, version = ?, updated_at = ?, expires_at = NULL WHERE id = ?`)
            .run(`__forgotten__${rowId}`, nextVersion, stamp, rowId);
          database.prepare("DELETE FROM source_links WHERE derived_kind = 'memory' AND derived_id = ?").run(rowId);
          blockSource(database, current.source_message_id, draft.removeSource);
          database.prepare(`INSERT INTO tombstones(object_kind, object_id, version, reason, created_at)
            VALUES ('memory', ?, ?, 'forget', ?) ON CONFLICT(object_kind, object_id) DO UPDATE SET version = excluded.version, created_at = excluded.created_at`)
            .run(rowId, nextVersion, stamp);
        } else if (draft.action === 'disable') {
          database.prepare("UPDATE memories SET state = 'disabled', version = ?, updated_at = ? WHERE id = ?").run(nextVersion, stamp, rowId);
        } else if (draft.action === 'enable') {
          const state = current.expires_at && Date.parse(current.expires_at) <= Date.now() ? 'expired' : 'active';
          database.prepare('UPDATE memories SET state = ?, version = ?, updated_at = ? WHERE id = ?').run(state, nextVersion, stamp, rowId);
        } else {
          if (current.state === 'forgotten') throw memoryError('MEMORY_FORGOTTEN', '已忘记的记忆不能恢复。');
          const nextSource = draft.sourceMessageId ?? current.source_message_id;
          const collision = findCurrent({ scopeKind: current.scope_kind, scopeId: current.scope_id }, draft.topicKey);
          if (collision && collision.id !== rowId) {
            throw memoryError('MEMORY_CONFLICT', '更正后的主题与另一条记忆冲突。', { current: serialize(collision) });
          }
          database.prepare(`UPDATE memories SET topic_key = ?, content = ?, source_message_id = ?, source_version = ?,
            expires_at = ?, state = 'active', version = ?, updated_at = ? WHERE id = ?`).run(
            draft.topicKey, draft.content, nextSource, nextSource ? Number(current.source_version || 1) + 1 : 0,
            draft.expiresAt, nextVersion, stamp, rowId,
          );
          database.prepare("DELETE FROM source_links WHERE derived_kind = 'memory' AND derived_id = ?").run(rowId);
          if (current.source_message_id) blockSource(database, current.source_message_id, draft.removeSource);
          if (nextSource && nextSource !== current.source_message_id) blockSource(database, nextSource, false);
        }
        if (['forget', 'update', 'disable'].includes(draft.action)) {
          invalidateCheckpoints(database, current.scope_kind, current.scope_id);
        }
        if (draft.action === 'update' && draft.sourceMessageId) {
          database.prepare(`INSERT INTO source_links(derived_kind, derived_id, source_kind, source_id, source_version)
            VALUES ('memory', ?, 'message', ?, ?) ON CONFLICT(derived_kind, derived_id, source_kind, source_id) DO UPDATE SET source_version = excluded.source_version`)
            .run(rowId, draft.sourceMessageId, Number(current?.source_version || 1) + 1);
        }
      }
      if (draft.action === 'create' && draft.sourceMessageId) {
        database.prepare(`INSERT INTO source_links(derived_kind, derived_id, source_kind, source_id, source_version)
          VALUES ('memory', ?, 'message', ?, 1) ON CONFLICT(derived_kind, derived_id, source_kind, source_id) DO UPDATE SET source_version = excluded.source_version`)
          .run(rowId, draft.sourceMessageId);
      }
      if (draft.removeSource && draft.sourceMessageId && draft.action !== 'forget') blockSource(database, draft.sourceMessageId, true);
      const row = findById(rowId);
      result = {
        ok: true, status: draft.action === 'forget' ? 'forgotten' : 'saved',
        memory: draft.action === 'forget' ? { id: rowId, state: 'forgotten', version: Number(row.version) } : serialize(row),
        revision: nextRevision(),
      };
    });
    if (['forget', 'update', 'disable', 'enable', 'create'].includes(draft.action)) {
      historyFacade.purgeMigrationBackups?.();
      emit();
    }
    if (draftKey) {
      while (operations.size >= 256) operations.delete(operations.keys().next().value);
      operations.set(draftKey, result);
    }
    return result;
  }

  function forgetFromUser({ id, expectedVersion, windowKey = 'default-window', operationId, removeSource = false } = {}) {
    const draft = prepare({ id, action: 'forget', expectedVersion, windowKey, removeSource });
    return commit({ draftId: draft.draftId, windowKey, operationId });
  }

  return {
    owner: OWNER, list, contextEntries, prepare, commit, forgetFromUser, getRevision,
    _draftsForTests: () => drafts,
  };
}

module.exports = { createBotMemoryService, normalizeContent, normalizeTopic, OWNER, MAX_CONTENT };
