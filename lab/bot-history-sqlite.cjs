'use strict';

// Private, single-writer Bot history storage on the runtime's built-in SQLite.
// Existing JSON history is never rewritten unless an explicit migration succeeds.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const DB_FILE = 'bot-history.sqlite3';
const SCHEMA_VERSION = 4;
const PAGE_LIMIT = 50;
const DEFAULT_TITLE = '新对话';
const DEFAULT_SESSION_ID = 'default';

function databaseClass() {
  return process.getBuiltinModule?.('node:sqlite')?.DatabaseSync || null;
}

function sqliteAvailable() {
  return Boolean(databaseClass());
}

function normalizeTitle(value) {
  const title = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  return title ? (title.length > 40 ? `${title.slice(0, 39)}…` : title) : DEFAULT_TITLE;
}

function titleFromText(text) {
  const clean = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
  if (!clean) return DEFAULT_TITLE;
  return clean.length > 26 ? `${clean.slice(0, 25)}…` : clean;
}

function privateFile(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try { fs.chmodSync(path.dirname(file), 0o700); } catch { /* user-managed directory */ }
  const fd = fs.openSync(file, 'a', 0o600);
  try { fs.fchmodSync(fd, 0o600); } finally { fs.closeSync(fd); }
}

function newId(prefix) {
  return `${prefix}-${crypto.randomUUID().slice(0, 12)}`;
}

function transact(database, fn) {
  database.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    database.exec('COMMIT');
    return result;
  } catch (error) {
    try { database.exec('ROLLBACK'); } catch { /* preserve the original failure */ }
    throw error;
  }
}

function invalidateCheckpoints(database, scopeKind, scopeId) {
  if (scopeKind === 'personal') {
    database.prepare('UPDATE checkpoints SET invalidated = 1 WHERE invalidated = 0').run();
  } else if (scopeKind === 'project' && scopeId) {
    database.prepare(`UPDATE checkpoints SET invalidated = 1 WHERE invalidated = 0
      AND session_id IN (SELECT id FROM sessions WHERE project_id = ?)`).run(String(scopeId));
  }
}

function openDatabase(file, { create = true } = {}) {
  const DatabaseSync = databaseClass();
  if (!DatabaseSync) throw new Error('当前运行环境缺少内置 SQLite，无法打开本地记忆库。');
  if (!create && !fs.existsSync(file)) throw new Error('记忆库尚未建立。');
  privateFile(file);
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout = 2000; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function ensureColumn(database, table, column, definition) {
  const columns = database.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some(item => item.name === column)) {
    database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

function schema(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      mode TEXT NOT NULL DEFAULT 'normal',
      project_id TEXT,
      project_name TEXT,
      title TEXT NOT NULL,
      generation INTEGER NOT NULL DEFAULT 0,
      revision INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS sessions_updated ON sessions(updated_at DESC, id DESC);

    CREATE TABLE IF NOT EXISTS messages (
      message_id TEXT PRIMARY KEY,
      scope_kind TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'complete',
      request_id TEXT,
      created_at TEXT NOT NULL,
      generation INTEGER NOT NULL DEFAULT 0,
      channel TEXT NOT NULL DEFAULT 'desktop',
      thread TEXT,
      tool_trace_json TEXT,
      replay_blocked INTEGER NOT NULL DEFAULT 0,
      UNIQUE(scope_kind, scope_id, seq)
    );
    CREATE INDEX IF NOT EXISTS messages_scope_seq ON messages(scope_kind, scope_id, seq DESC);
    CREATE INDEX IF NOT EXISTS messages_scope_request ON messages(scope_kind, scope_id, request_id);

    CREATE TABLE IF NOT EXISTS requests (
      request_id TEXT NOT NULL,
      scope_kind TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      status TEXT NOT NULL,
      user_seq INTEGER,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      error TEXT,
      assistant_message_id TEXT,
      PRIMARY KEY(request_id, scope_kind, scope_id)
    );

    CREATE TABLE IF NOT EXISTS session_grants (
      session_id TEXT NOT NULL,
      recipient_hash TEXT NOT NULL,
      granted_at TEXT NOT NULL,
      PRIMARY KEY(session_id, recipient_hash)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS tool_results (
      result_id TEXT PRIMARY KEY,
      scope_kind TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      request_id TEXT,
      payload TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS tool_results_expiry ON tool_results(expires_at);

    CREATE TABLE IF NOT EXISTS usage (
      session_id TEXT NOT NULL DEFAULT '',
      request_id TEXT NOT NULL,
      purpose TEXT NOT NULL DEFAULT 'main',
      round INTEGER NOT NULL DEFAULT 0,
      attempt INTEGER NOT NULL DEFAULT 0,
      model_hash TEXT,
      input_tokens INTEGER,
      output_tokens INTEGER,
      cached_tokens INTEGER,
      cache_write_tokens INTEGER,
      thoughts_tokens INTEGER,
      estimated INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'unknown',
      duration_ms INTEGER,
      created_at TEXT NOT NULL,
      PRIMARY KEY(session_id, request_id, purpose, round, attempt)
    );

    CREATE TABLE IF NOT EXISTS task_links (
      operation_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      generation INTEGER NOT NULL DEFAULT 0,
      request_id TEXT NOT NULL,
      tool_seq INTEGER NOT NULL DEFAULT 0,
      source_message_id TEXT,
      state TEXT NOT NULL DEFAULT 'pending',
      job_id TEXT,
      project_id TEXT,
      target_clone_id TEXT,
      actual_clone_id TEXT,
      conversation_id TEXT,
      title TEXT,
      reason TEXT,
      error TEXT,
      result_summary TEXT,
      evidence_json TEXT,
      verified_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS task_links_session ON task_links(session_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS task_links_job ON task_links(job_id);
    CREATE INDEX IF NOT EXISTS task_links_source ON task_links(source_message_id);

    CREATE TABLE IF NOT EXISTS checkpoints (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      start_seq INTEGER NOT NULL,
      end_seq INTEGER NOT NULL,
      source_version TEXT NOT NULL,
      prev_id TEXT,
      summary TEXT NOT NULL,
      method TEXT NOT NULL,
      invalidated INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY,
      owner_scope TEXT NOT NULL,
      scope_kind TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      topic_key TEXT NOT NULL,
      content TEXT NOT NULL,
      source_message_id TEXT,
      source_version INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      expires_at TEXT,
      UNIQUE(owner_scope, scope_kind, scope_id, topic_key)
    );
    CREATE INDEX IF NOT EXISTS memories_scope ON memories(owner_scope, scope_kind, scope_id, state);

    CREATE TABLE IF NOT EXISTS source_links (
      derived_kind TEXT NOT NULL,
      derived_id TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      source_id TEXT NOT NULL,
      source_version INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(derived_kind, derived_id, source_kind, source_id)
    );
    CREATE INDEX IF NOT EXISTS source_links_source ON source_links(source_kind, source_id);

    CREATE TABLE IF NOT EXISTS tombstones (
      object_kind TEXT NOT NULL,
      object_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY(object_kind, object_id)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS quarantine (
      id TEXT PRIMARY KEY,
      source_kind TEXT NOT NULL,
      source_index INTEGER NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS deleted_scopes (
      scope_kind TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      deleted_at TEXT NOT NULL,
      PRIMARY KEY(scope_kind, scope_id)
    ) WITHOUT ROWID;
  `);
}

function sessionIdOf(row) {
  return row.id;
}

function rowToSession(row) {
  return {
    id: sessionIdOf(row),
    title: row.title,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    projectId: row.project_id || null,
    projectName: row.project_name || null,
    mode: row.mode || 'normal',
    generation: Number(row.generation || 0),
    revision: Number(row.revision || 1),
  };
}

function parseTrace(value) {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch { return undefined; }
}


function insertMessageRow(database, message, { activeSessionId, findSession } = {}) {
  const input = message && typeof message === 'object' ? { ...message } : null;
  if (!input || typeof input.text !== 'string') throw new Error('消息格式无效。');
  const desktop = input.channel === 'desktop' || (!input.channel && (input.thread === 'desktop' || !input.thread));
  const scopeKind = desktop ? 'desktop' : 'remote';
  let scopeId;
  let generation = 0;
  if (desktop) {
    if (input.sessionId && !findSession(input.sessionId)) throw new Error('未找到该对话。');
    const chosen = input.sessionId || activeSessionId();
    scopeId = chosen;
    generation = Number(findSession(scopeId)?.generation || 0);
  } else {
    scopeId = String(input.thread ?? input.channel ?? '');
    if (!scopeId) throw new Error('远程会话标识无效。');
  }
  const what = database.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM messages WHERE scope_kind = ? AND scope_id = ?')
    .get(scopeKind, scopeId);
  const seq = Number(what?.seq || 0) + 1;
  const stamp = input.timestamp || new Date().toISOString();
  const messageId = input.messageId && typeof input.messageId === 'string' ? input.messageId : newId('msg');
  const trace = Array.isArray(input.toolTrace) && input.toolTrace.length ? JSON.stringify(input.toolTrace) : null;
  database.prepare(`INSERT OR IGNORE INTO messages(message_id, scope_kind, scope_id, seq, role, text, status, request_id,
    created_at, generation, channel, thread, tool_trace_json, replay_blocked)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    messageId, scopeKind, scopeId, seq, String(input.role || 'user'), input.text,
    String(input.status || 'complete'), input.requestId || null, stamp, generation,
    desktop ? 'desktop' : String(input.channel || 'remote'), input.thread || null, trace,
    input.replayBlocked ? 1 : 0,
  );
  if (desktop) {
    const session = database.prepare('SELECT * FROM sessions WHERE id = ?').get(scopeId);
    const nextTitle = input.role === 'user' && (!session.title || session.title === DEFAULT_TITLE)
      ? titleFromText(input.text) : session.title;
    database.prepare('UPDATE sessions SET updated_at = ?, title = ?, revision = revision + 1 WHERE id = ?')
      .run(stamp, nextTitle, scopeId);
  }
  return rowToMessage(database.prepare('SELECT * FROM messages WHERE message_id = ?').get(messageId));
}

function rowToMessage(row) {
  const trace = parseTrace(row.tool_trace_json);
  return {
    messageId: row.message_id,
    seq: Number(row.seq),
    role: row.role,
    text: row.text,
    status: row.status,
    requestId: row.request_id || undefined,
    timestamp: row.created_at,
    generation: Number(row.generation || 0),
    ...(row.scope_kind === 'desktop' ? { channel: 'desktop', sessionId: row.scope_id } : { channel: row.channel || 'remote', thread: row.thread || row.scope_id }),
    ...(trace?.length ? { toolTrace: trace } : {}),
    ...(row.replay_blocked ? { replayBlocked: true } : {}),
  };
}

function migrateUsageSchema(database) {
  const columns = database.prepare('PRAGMA table_info(usage)').all();
  if (!columns.length) return;
  if (!columns.some(column => column.name === 'session_id')) {
    transact(database, () => {
      database.exec(`
        ALTER TABLE usage RENAME TO usage_v2;
        CREATE TABLE usage (
          session_id TEXT NOT NULL DEFAULT '',
          request_id TEXT NOT NULL,
          purpose TEXT NOT NULL DEFAULT 'main',
          round INTEGER NOT NULL DEFAULT 0,
          attempt INTEGER NOT NULL DEFAULT 0,
          model_hash TEXT,
          input_tokens INTEGER,
          output_tokens INTEGER,
          cached_tokens INTEGER,
          cache_write_tokens INTEGER,
          thoughts_tokens INTEGER,
          estimated INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'unknown',
          duration_ms INTEGER,
          created_at TEXT NOT NULL,
          PRIMARY KEY(session_id, request_id, purpose, round, attempt)
        );
        INSERT OR REPLACE INTO usage(session_id, request_id, purpose, round, attempt, model_hash,
          input_tokens, output_tokens, cached_tokens, cache_write_tokens, thoughts_tokens,
          estimated, status, duration_ms, created_at)
        SELECT
          COALESCE((
            SELECT CASE WHEN COUNT(DISTINCT scope_id) = 1 THEN MAX(scope_id) ELSE '' END
            FROM requests r
            WHERE r.request_id = old.request_id AND r.scope_kind = 'desktop'
          ), ''),
          old.request_id, old.purpose, old.round, old.attempt, old.model_hash,
          old.input_tokens, old.output_tokens, old.cached_tokens, old.cache_write_tokens, old.thoughts_tokens,
          old.estimated,
          CASE
            WHEN old.input_tokens IS NOT NULL AND old.output_tokens IS NOT NULL THEN 'reported'
            WHEN old.input_tokens IS NOT NULL OR old.output_tokens IS NOT NULL THEN 'partial'
            ELSE 'unknown'
          END,
          old.duration_ms, old.created_at
        FROM usage_v2 old;
        DROP TABLE usage_v2;
      `);
    });
  } else {
    ensureColumn(database, 'usage', 'status', "TEXT NOT NULL DEFAULT 'reported'");
  }
  database.exec('CREATE INDEX IF NOT EXISTS usage_request ON usage(request_id)');
  database.exec('CREATE INDEX IF NOT EXISTS usage_session_created ON usage(session_id, created_at DESC)');
}

function createBotHistorySqlite({ file, mode = 'normal', upgradeFromJson = false } = {}) {
  if (!file) throw new Error('缺少 Bot 历史库位置。');
  let db = openDatabase(file);
  try {
    const existingVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version || 0);
    if (existingVersion > SCHEMA_VERSION) {
      throw new Error(`本地历史库版本 ${existingVersion} 高于当前支持的 ${SCHEMA_VERSION}，拒绝降级写入。`);
    }
    schema(db);
    ensureColumn(db, 'requests', 'assistant_message_id', 'TEXT');
    migrateUsageSchema(db);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  } catch (error) {
    try { db.close(); } catch { /* ignore */ }
    throw error;
  }

  function close() {
    if (!db) return;
    try { db.close(); } finally { db = null; }
  }

  function requireDb() {
    if (!db) throw new Error('本地历史库已关闭。');
    return db;
  }

  function meta(key) {
    return requireDb().prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value;
  }

  function setMeta(key, value) {
    requireDb().prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, String(value));
  }

  function ensureDefaultIfEmpty() {
    const row = requireDb().prepare('SELECT COUNT(*) AS n FROM sessions').get();
    if (Number(row?.n || 0) > 0) return;
    const stamp = new Date().toISOString();
    requireDb().prepare(`INSERT INTO sessions(id, mode, title, generation, revision, created_at, updated_at)
      VALUES (?, 'normal', ?, 0, 1, ?, ?)`).run(DEFAULT_SESSION_ID, DEFAULT_TITLE, stamp, stamp);
    requireDb().prepare("INSERT INTO meta(key, value) VALUES ('activeSessionId', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(DEFAULT_SESSION_ID);
  }
  ensureDefaultIfEmpty();

  function findSession(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return null;
    return requireDb().prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId) || null;
  }

  function sessionInfo(sessionId) {
    const row = findSession(sessionId);
    return row ? rowToSession(row) : null;
  }

  function findMessage(messageId) {
    if (typeof messageId !== 'string' || !messageId) return null;
    return requireDb().prepare('SELECT * FROM messages WHERE message_id = ?').get(messageId) || null;
  }

  function getMessage(messageId) {
    if (typeof messageId !== 'string' || !messageId) return null;
    const row = requireDb().prepare(`SELECT m.*, s.project_id, s.project_name, s.title AS session_title,
      s.generation AS session_generation, r.status AS request_status
      FROM messages m JOIN sessions s ON s.id = m.scope_id
      LEFT JOIN requests r ON r.request_id = m.request_id AND r.scope_kind = 'desktop' AND r.scope_id = m.scope_id
      WHERE m.message_id = ? AND m.scope_kind = 'desktop' AND m.channel = 'desktop'
        AND m.role IN ('user', 'assistant') AND m.status = 'complete' AND m.replay_blocked = 0
        AND m.generation = COALESCE(s.generation, 0)
        AND (m.request_id IS NULL OR r.request_id IS NULL OR r.status = 'completed')
        AND (m.request_id IS NULL OR NOT EXISTS (
          SELECT 1 FROM messages x WHERE x.request_id = m.request_id AND x.scope_kind = 'desktop'
            AND x.scope_id = m.scope_id AND (x.replay_blocked = 1 OR x.status <> 'complete')
        ))`).get(messageId);
    if (!row) return null;
    return {
      ...rowToMessage(row),
      projectId: row.project_id || null, projectName: row.project_name || null,
      sessionTitle: row.session_title || '', requestStatus: row.request_status || null,
      generation: Number(row.generation || 0),
    };
  }

  function snippetFor(text, terms) {
    const compact = String(text || '').replace(/\s+/g, ' ');
    const low = compact.toLowerCase();
    const first = Math.min(...terms.map(term => { const at = low.indexOf(term); return at < 0 ? low.length : at; }));
    const start = Math.max(0, first - 60);
    return `${start > 0 ? '…' : ''}${compact.slice(start, start + 170)}${start + 170 < compact.length ? '…' : ''}`;
  }

  function decodeSearchCursor(cursor) {
    if (!cursor) return 0;
    try {
      const parsed = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
      return Math.max(0, Math.floor(Number(parsed?.offset) || 0));
    } catch { return 0; }
  }

  function searchMessagesPage({ query, sessionId = null, projectId = null, limit = 8, cursor = null } = {}) {
    const rawQuery = String(query || '').trim();
    const terms = rawQuery.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
    if (!rawQuery) return { results: [], nextCursor: null, hasMore: false };
    const size = Math.max(1, Math.min(30, Math.floor(Number(limit) || 8)));
    const offset = decodeSearchCursor(cursor);
    const clauses = ["m.scope_kind = 'desktop'", "m.channel = 'desktop'", "m.role IN ('user', 'assistant')",
      'm.replay_blocked = 0', "m.status = 'complete'", 'm.generation = COALESCE(s.generation, 0)'];
    const params = [];
    if (sessionId) {
      clauses.push('m.scope_id = ?');
      params.push(String(sessionId));
    } else if (projectId) {
      clauses.push('s.project_id = ?');
      params.push(String(projectId));
    } else {
      return { results: [], nextCursor: null, hasMore: false };
    }
    const matchParts = [];
    if (rawQuery.length <= 160) {
      matchParts.push('m.message_id = ?');
      params.push(rawQuery);
      matchParts.push(`EXISTS (SELECT 1 FROM task_links tl WHERE tl.source_message_id = m.message_id
        AND (tl.job_id = ? OR tl.operation_id = ?))`);
      params.push(rawQuery, rawQuery);
    }
    if (terms.length) {
      matchParts.push(`(${terms.map(() => 'instr(lower(m.text), ?) > 0').join(' AND ')})`);
      params.push(...terms);
    }
    clauses.push(`(${matchParts.join(' OR ')})`);
    const rows = requireDb().prepare(`SELECT m.*, s.project_id, s.project_name, s.title AS session_title
      FROM messages m JOIN sessions s ON s.id = m.scope_id
      LEFT JOIN requests r ON r.request_id = m.request_id AND r.scope_kind = 'desktop' AND r.scope_id = m.scope_id
      WHERE ${clauses.join(' AND ')}
        AND (m.request_id IS NULL OR r.request_id IS NULL OR r.status = 'completed')
        AND (m.request_id IS NULL OR NOT EXISTS (
          SELECT 1 FROM messages x WHERE x.request_id = m.request_id AND x.scope_kind = 'desktop'
            AND x.scope_id = m.scope_id AND (x.replay_blocked = 1 OR x.status <> 'complete')
        ))
      ORDER BY m.created_at DESC, m.scope_id ASC, m.seq DESC, m.message_id ASC LIMIT ? OFFSET ?`)
      .all(...params, size + 1, offset);
    const hasMore = rows.length > size;
    const results = rows.slice(0, size).map(row => ({
      messageId: row.message_id, sessionId: row.scope_id, seq: Number(row.seq), role: row.role,
      snippet: snippetFor(row.text, terms.length ? terms : [rawQuery.toLowerCase()]),
      createdAt: row.created_at, replayBlocked: false,
      projectId: row.project_id || null, projectName: row.project_name || null,
      sessionTitle: row.session_title || '', temporary: false,
    }));
    return {
      results,
      nextCursor: hasMore ? Buffer.from(JSON.stringify({ offset: offset + size }), 'utf8').toString('base64url') : null,
      hasMore,
    };
  }

  function searchMessages(opts = {}) {
    return searchMessagesPage(opts).results;
  }

  function activeSessionId() {
    const saved = meta('activeSessionId');
    return saved && findSession(saved) ? saved : (requireDb().prepare('SELECT id FROM sessions ORDER BY updated_at DESC, id DESC LIMIT 1').get()?.id || DEFAULT_SESSION_ID);
  }

  function listSessions() {
    return requireDb().prepare(`SELECT s.*, (SELECT COUNT(*) FROM messages m WHERE m.scope_kind = 'desktop' AND m.scope_id = s.id) AS message_count
      FROM sessions s ORDER BY s.updated_at DESC, s.id DESC`).all().map(row => ({
      ...rowToSession(row),
      messageCount: Number(row.message_count || 0),
    }));
  }

  function messagesOfSession(sessionId = activeSessionId()) {
    return requireDb().prepare(`SELECT * FROM messages WHERE scope_kind = 'desktop' AND scope_id = ? ORDER BY seq ASC`)
      .all(sessionId).map(rowToMessage);
  }

  function remoteMessages(thread) {
    return requireDb().prepare(`SELECT * FROM messages WHERE scope_kind = 'remote' AND scope_id = ? ORDER BY seq ASC`)
      .all(thread).map(rowToMessage);
  }

  function appendMessage(message) {
    return transact(requireDb(), () => insertMessageRow(requireDb(), message, { activeSessionId, findSession }));
  }

  function createSession(title = '', { projectId = null, projectName = null, mode: sessionMode = mode } = {}) {
    return transact(requireDb(), () => {
      let id = newId('s');
      while (findSession(id)) id = newId('s');
      const stamp = new Date().toISOString();
      requireDb().prepare(`INSERT INTO sessions(id, mode, project_id, project_name, title, generation, revision, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 0, 1, ?, ?)`).run(id, sessionMode || 'normal', projectId || null, projectName || null, normalizeTitle(title), stamp, stamp);
      requireDb().prepare("INSERT INTO meta(key, value) VALUES ('activeSessionId', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(id);
      return { ...rowToSession(findSession(id)), messageCount: 0 };
    });
  }

  function switchSession(sessionId) {
    if (typeof sessionId !== 'string' || !findSession(sessionId)) throw new Error('未找到该对话。');
    requireDb().prepare("INSERT INTO meta(key, value) VALUES ('activeSessionId', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(sessionId);
    return sessionId;
  }

  function deleteSession(sessionId, { removeMemories = false } = {}) {
    if (typeof sessionId !== 'string' || !findSession(sessionId)) return false;
    return transact(requireDb(), () => {
      const messageIds = requireDb().prepare("SELECT message_id FROM messages WHERE scope_kind = 'desktop' AND scope_id = ?")
        .all(sessionId).map(row => row.message_id);
      const sourceMemoryIds = new Set(requireDb().prepare(`SELECT id FROM memories WHERE source_message_id IN
        (SELECT message_id FROM messages WHERE scope_kind = 'desktop' AND scope_id = ?)`).all(sessionId).map(row => row.id));
      for (const messageId of messageIds) {
        for (const row of requireDb().prepare("SELECT derived_id FROM source_links WHERE derived_kind = 'memory' AND source_kind = 'message' AND source_id = ?").all(messageId)) {
          sourceMemoryIds.add(row.derived_id);
        }
      }
      const stamp = new Date().toISOString();
      for (const id of sourceMemoryIds) {
        if (removeMemories) {
          const scope = requireDb().prepare('SELECT scope_kind, scope_id FROM memories WHERE id = ?').get(id);
          requireDb().prepare(`UPDATE memories SET state = 'forgotten', content = '', topic_key = ?, source_message_id = NULL,
            source_version = 0, version = version + 1, updated_at = ?, expires_at = NULL WHERE id = ?`)
            .run(`__forgotten__${id}`, stamp, id);
          requireDb().prepare("DELETE FROM source_links WHERE derived_kind = 'memory' AND derived_id = ?").run(id);
          requireDb().prepare(`INSERT INTO tombstones(object_kind, object_id, version, reason, created_at)
            VALUES ('memory', ?, (SELECT version FROM memories WHERE id = ?), 'delete-session', ?)
            ON CONFLICT(object_kind, object_id) DO UPDATE SET version = excluded.version, created_at = excluded.created_at`)
            .run(id, id, stamp);
          if (scope) invalidateCheckpoints(requireDb(), scope.scope_kind, scope.scope_id);
        } else {
          requireDb().prepare('UPDATE memories SET source_message_id = NULL, source_version = 0, version = version + 1, updated_at = ? WHERE id = ?')
            .run(stamp, id);
        }
      }
      for (const messageId of messageIds) {
        requireDb().prepare("DELETE FROM source_links WHERE source_kind = 'message' AND source_id = ?").run(messageId);
      }
      requireDb().prepare("DELETE FROM messages WHERE scope_kind = 'desktop' AND scope_id = ?").run(sessionId);
      requireDb().prepare('DELETE FROM checkpoints WHERE session_id = ?').run(sessionId);
      requireDb().prepare("DELETE FROM requests WHERE scope_kind = 'desktop' AND scope_id = ?").run(sessionId);
      requireDb().prepare('DELETE FROM usage WHERE session_id = ?').run(sessionId);
      requireDb().prepare('DELETE FROM task_links WHERE session_id = ?').run(sessionId);
      requireDb().prepare('DELETE FROM session_grants WHERE session_id = ?').run(sessionId);
      requireDb().prepare("DELETE FROM tool_results WHERE scope_kind = 'desktop' AND scope_id = ?").run(sessionId);
      requireDb().prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
      requireDb().prepare("INSERT INTO deleted_scopes(scope_kind, scope_id, deleted_at) VALUES ('desktop', ?, ?) ON CONFLICT(scope_kind, scope_id) DO UPDATE SET deleted_at = excluded.deleted_at")
        .run(sessionId, stamp);
      const remaining = requireDb().prepare('SELECT id FROM sessions ORDER BY updated_at DESC, id DESC LIMIT 1').get();
      if (!remaining) {
        requireDb().prepare(`INSERT INTO sessions(id, mode, title, generation, revision, created_at, updated_at)
          VALUES (?, 'normal', ?, 0, 1, ?, ?)`).run(DEFAULT_SESSION_ID, DEFAULT_TITLE, stamp, stamp);
        requireDb().prepare("INSERT INTO meta(key, value) VALUES ('activeSessionId', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(DEFAULT_SESSION_ID);
      } else {
        requireDb().prepare("INSERT INTO meta(key, value) VALUES ('activeSessionId', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(remaining.id);
      }
      return true;
    });
  }

  function clearSession(sessionId = activeSessionId()) {
    if (typeof sessionId !== 'string' || !findSession(sessionId)) throw new Error('未找到该对话。');
    return transact(requireDb(), () => {
      const stamp = new Date().toISOString();
      const messageIds = requireDb().prepare("SELECT message_id FROM messages WHERE scope_kind = 'desktop' AND scope_id = ?")
        .all(sessionId).map(row => row.message_id);
      for (const messageId of messageIds) {
        requireDb().prepare("DELETE FROM source_links WHERE source_kind = 'message' AND source_id = ?").run(messageId);
      }
      requireDb().prepare(`UPDATE memories SET source_message_id = NULL, source_version = 0, version = version + 1, updated_at = ?
        WHERE source_message_id IN (SELECT message_id FROM messages WHERE scope_kind = 'desktop' AND scope_id = ?)`)
        .run(stamp, sessionId);
      requireDb().prepare("DELETE FROM messages WHERE scope_kind = 'desktop' AND scope_id = ?").run(sessionId);
      requireDb().prepare('DELETE FROM checkpoints WHERE session_id = ?').run(sessionId);
      requireDb().prepare("DELETE FROM requests WHERE scope_kind = 'desktop' AND scope_id = ?").run(sessionId);
      requireDb().prepare('DELETE FROM usage WHERE session_id = ?').run(sessionId);
      requireDb().prepare('DELETE FROM task_links WHERE session_id = ?').run(sessionId);
      requireDb().prepare("DELETE FROM tool_results WHERE scope_kind = 'desktop' AND scope_id = ?").run(sessionId);
      requireDb().prepare(`UPDATE sessions SET updated_at = ?, generation = generation + 1, revision = revision + 1 WHERE id = ?`)
        .run(stamp, sessionId);
      requireDb().prepare("INSERT INTO meta(key, value) VALUES ('activeSessionId', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(sessionId);
    });
  }

  function pageMessages(sessionId = activeSessionId(), { beforeSeq = null, limit = PAGE_LIMIT } = {}) {
    if (!findSession(sessionId)) throw new Error('未找到该对话。');
    const bounded = Math.max(1, Math.min(PAGE_LIMIT, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : PAGE_LIMIT));
    const boundary = beforeSeq === null || beforeSeq === undefined ? null : Math.max(1, Math.floor(Number(beforeSeq)));
    const rows = boundary === null
      ? requireDb().prepare(`SELECT * FROM messages WHERE scope_kind = 'desktop' AND scope_id = ? ORDER BY seq DESC LIMIT ?`).all(sessionId, bounded + 1)
      : requireDb().prepare(`SELECT * FROM messages WHERE scope_kind = 'desktop' AND scope_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?`).all(sessionId, boundary, bounded + 1);
    const hasMore = rows.length > bounded;
    const pageRows = rows.slice(0, bounded);
    const messages = pageRows.slice().reverse().map(rowToMessage);
    return {
      sessionId, messages,
      nextBeforeSeq: hasMore ? Number(pageRows[pageRows.length - 1].seq) : null,
      hasMore,
      total: Number(requireDb().prepare(`SELECT COUNT(*) AS n FROM messages WHERE scope_kind = 'desktop' AND scope_id = ?`).get(sessionId)?.n || 0),
    };
  }

  function sessionMetadata() {
    return requireDb().prepare('SELECT id, mode, project_id, project_name, generation, revision FROM sessions ORDER BY updated_at DESC, id DESC').all()
      .map(rowToSession);
  }

  function markRequestStale() {
    const db = requireDb();
    const running = db.prepare("SELECT request_id, scope_id, user_seq FROM requests WHERE status = 'running'").all();
    for (const row of running) {
      if (row.user_seq != null) {
        db.prepare(`UPDATE messages SET status = 'interrupted' WHERE scope_kind = 'desktop' AND scope_id = ?
          AND request_id = ? AND role = 'user'`).run(row.scope_id, row.request_id);
      }
    }
    db.prepare("UPDATE requests SET status = 'interrupted', ended_at = ? WHERE status = 'running'").run(new Date().toISOString());
  }
  markRequestStale();

  function exportSnapshot() {
    const sessions = requireDb().prepare('SELECT * FROM sessions ORDER BY created_at ASC, id ASC').all().map(rowToSession);
    const messages = requireDb().prepare(`SELECT * FROM messages WHERE scope_kind IN ('desktop', 'remote') ORDER BY
      CASE scope_kind WHEN 'desktop' THEN 0 ELSE 1 END, scope_id ASC, seq ASC`).all().map(rowToMessage);
    return { activeSessionId: activeSessionId(), sessions, messages };
  }

  return {
    kind: 'sqlite', file,
    getActiveSessionId: activeSessionId,
    hasSession: id => Boolean(findSession(id)),
    sessionInfo,
    findMessage,
    getMessage,
    searchMessages,
    searchMessagesPage,
    getDatabase: () => requireDb(),
    listSessions, listSessionsPage: ({ page = 0, limit = 30 } = {}) => {
      const all = listSessions();
      const size = Math.max(1, Math.min(100, Math.floor(Number(limit) || 30)));
      const start = Math.max(0, Math.floor(Number(page) || 0)) * size;
      return { sessions: all.slice(start, start + size), hasMore: start + size < all.length };
    },
    sessionMetadata,
    getDesktopMessages: messagesOfSession,
    getRemoteThreadMessages: remoteMessages,
    messagesPage: pageMessages,
    appendMessage, createSession, switchSession, deleteSession, clearSession,
    getMeta: meta,
    setMeta,
    exportSnapshot,
    close,
    _unsafeDatabaseForTests: () => requireDb(),
  };
}

function historyDatabasePath(historyFile) {
  return path.join(path.dirname(historyFile), DB_FILE);
}

module.exports = {
  DB_FILE, SCHEMA_VERSION, PAGE_LIMIT, DEFAULT_TITLE, DEFAULT_SESSION_ID,
  sqliteAvailable, openDatabase, schema, transact, newId, normalizeTitle, titleFromText,
  rowToSession, rowToMessage, insertMessageRow, createBotHistorySqlite, historyDatabasePath,
  invalidateCheckpoints,
};
