'use strict';

// Sanitized per-attempt usage/accounting. Unknown fields remain null, never zero.
const MAX_MEMORY_REQUESTS = 128;

function normalizeCount(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : null;
}

function computeStatus(row) {
  const hasInput = row.input_tokens !== null && row.input_tokens !== undefined;
  const hasOutput = row.output_tokens !== null && row.output_tokens !== undefined;
  if (hasInput && hasOutput) return 'reported';
  if (hasInput || hasOutput) return 'partial';
  return 'unknown';
}

function createUsageStore({ historyStore } = {}) {
  const memory = new Map();

  function sqliteDb() {
    const store = historyStore?.getCurrentStore?.();
    if (store?.kind !== 'sqlite' || typeof store.getDatabase !== 'function') return null;
    return store.getDatabase();
  }

  function rowToUsage(row) {
    return {
      sessionId: row.session_id || '',
      requestId: row.request_id, purpose: row.purpose, round: Number(row.round), attempt: Number(row.attempt),
      modelHash: row.model_hash || null,
      inputTokens: row.input_tokens == null ? null : Number(row.input_tokens),
      outputTokens: row.output_tokens == null ? null : Number(row.output_tokens),
      cachedTokens: row.cached_tokens == null ? null : Number(row.cached_tokens),
      cacheWriteTokens: row.cache_write_tokens == null ? null : Number(row.cache_write_tokens),
      thoughtsTokens: row.thoughts_tokens == null ? null : Number(row.thoughts_tokens),
      estimated: Boolean(row.estimated), status: row.status || computeStatus(row),
      durationMs: row.duration_ms == null ? null : Number(row.duration_ms),
      createdAt: row.created_at,
    };
  }

  function record(input = {}) {
    if (!input.requestId) return null;
    const sessionId = String(input.sessionId || '');
    const key = [sessionId, String(input.requestId), String(input.purpose || 'main'), Number(input.round) || 0, Number(input.attempt) || 0];
    const db = sqliteDb();
    if (db) {
      const existing = db.prepare('SELECT * FROM usage WHERE session_id = ? AND request_id = ? AND purpose = ? AND round = ? AND attempt = ?')
        .get(...key);
      const pick = (value, column) => {
        if (value === undefined) return existing ? existing[column] : null;
        if (value === null) return null;
        const normalized = normalizeCount(value);
        return normalized === undefined ? (existing ? existing[column] : null) : normalized;
      };
      const next = {
        model_hash: input.modelHash || existing?.model_hash || null,
        input_tokens: pick(input.inputTokens, 'input_tokens'),
        output_tokens: pick(input.outputTokens, 'output_tokens'),
        cached_tokens: pick(input.cachedTokens, 'cached_tokens'),
        cache_write_tokens: pick(input.cacheWriteTokens, 'cache_write_tokens'),
        thoughts_tokens: pick(input.thoughtsTokens, 'thoughts_tokens'),
        estimated: input.estimated === undefined ? Number(existing?.estimated || 0) : (input.estimated ? 1 : 0),
        duration_ms: pick(input.durationMs, 'duration_ms'),
        created_at: existing?.created_at || new Date().toISOString(),
      };
      next.status = computeStatus(next);
      db.prepare(`INSERT INTO usage(session_id, request_id, purpose, round, attempt, model_hash,
        input_tokens, output_tokens, cached_tokens, cache_write_tokens, thoughts_tokens,
        estimated, status, duration_ms, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id, request_id, purpose, round, attempt) DO UPDATE SET
          model_hash = excluded.model_hash, input_tokens = excluded.input_tokens,
          output_tokens = excluded.output_tokens, cached_tokens = excluded.cached_tokens,
          cache_write_tokens = excluded.cache_write_tokens, thoughts_tokens = excluded.thoughts_tokens,
          estimated = excluded.estimated, status = excluded.status,
          duration_ms = excluded.duration_ms`).run(
        key[0], key[1], key[2], key[3], key[4],
        next.model_hash, next.input_tokens, next.output_tokens, next.cached_tokens,
        next.cache_write_tokens, next.thoughts_tokens, next.estimated, next.status,
        next.duration_ms, next.created_at,
      );
      const saved = db.prepare('SELECT * FROM usage WHERE session_id = ? AND request_id = ? AND purpose = ? AND round = ? AND attempt = ?')
        .get(...key);
      return saved ? rowToUsage(saved) : null;
    }
    const mapKey = key.join('\u0000');
    const previous = memory.get(mapKey) || { createdAt: new Date().toISOString() };
    const pick = (value, field) => {
      if (value === undefined) return previous[field] ?? null;
      if (value === null) return null;
      const normalized = normalizeCount(value);
      return normalized === undefined ? (previous[field] ?? null) : normalized;
    };
    const next = {
      sessionId, requestId: key[1], purpose: key[2], round: key[3], attempt: key[4],
      modelHash: input.modelHash || previous.modelHash || null,
      inputTokens: pick(input.inputTokens, 'inputTokens'),
      outputTokens: pick(input.outputTokens, 'outputTokens'),
      cachedTokens: pick(input.cachedTokens, 'cachedTokens'),
      cacheWriteTokens: pick(input.cacheWriteTokens, 'cacheWriteTokens'),
      thoughtsTokens: pick(input.thoughtsTokens, 'thoughtsTokens'),
      estimated: input.estimated === undefined ? Boolean(previous.estimated) : Boolean(input.estimated),
      durationMs: pick(input.durationMs, 'durationMs'),
      createdAt: previous.createdAt,
    };
    next.status = computeStatus({ input_tokens: next.inputTokens, output_tokens: next.outputTokens });
    memory.set(mapKey, next);
    const requests = [...new Set([...memory.values()].map(row => `${row.sessionId}\u0000${row.requestId}`))];
    while (requests.length > MAX_MEMORY_REQUESTS) {
      const drop = requests.shift();
      for (const mapKeyToDrop of [...memory.keys()]) if (mapKeyToDrop.startsWith(`${drop}\u0000`)) memory.delete(mapKeyToDrop);
    }
    return { ...next };
  }

  function list(requestIdOrOptions, options = {}) {
    const requestId = typeof requestIdOrOptions === 'object' && requestIdOrOptions
      ? requestIdOrOptions.requestId : requestIdOrOptions;
    const sessionId = typeof requestIdOrOptions === 'object' && requestIdOrOptions
      ? (requestIdOrOptions.sessionId ?? null) : (options?.sessionId ?? null);
    if (!requestId) return [];
    const db = sqliteDb();
    if (db) {
      const rows = sessionId === null || sessionId === undefined
        ? db.prepare('SELECT * FROM usage WHERE request_id = ? ORDER BY round ASC, attempt ASC, purpose ASC').all(String(requestId))
        : db.prepare('SELECT * FROM usage WHERE request_id = ? AND session_id = ? ORDER BY round ASC, attempt ASC, purpose ASC')
          .all(String(requestId), String(sessionId));
      return rows.map(rowToUsage);
    }
    return [...memory.values()].filter(row => row.requestId === String(requestId)
      && (sessionId === null || sessionId === undefined || row.sessionId === String(sessionId)))
      .sort((a, b) => a.round - b.round || a.attempt - b.attempt || a.purpose.localeCompare(b.purpose))
      .map(row => ({ ...row }));
  }

  function summarizeRows(rows, requestId) {
    if (!rows.length) return null;
    const mainRows = rows.filter(row => row.purpose === 'main');
    const summaryRows = rows.filter(row => row.purpose === 'summary');
    const sumField = (list, field) => {
      const values = list.map(row => row[field]).filter(value => value !== null && value !== undefined);
      return values.length ? values.reduce((a, b) => a + b, 0) : null;
    };
    const completeCache = mainRows.length > 0 && mainRows.every(row =>
      !row.estimated && Number.isSafeInteger(row.inputTokens) && Number.isSafeInteger(row.cachedTokens)
      && row.cachedTokens <= row.inputTokens);
    const input = sumField(mainRows, 'inputTokens');
    const cached = sumField(mainRows, 'cachedTokens');
    const mainSummary = {
      calls: mainRows.length,
      rounds: new Set(mainRows.map(row => row.round)).size,
      inputTokens: input,
      cacheHitRatio: completeCache && input > 0 ? cached / input : null,
      outputTokens: sumField(mainRows, 'outputTokens'),
      cachedTokens: cached,
      cacheWriteTokens: sumField(mainRows, 'cacheWriteTokens'),
      thoughtsTokens: sumField(mainRows, 'thoughtsTokens'),
      reportedCalls: mainRows.filter(row => row.status === 'reported' || row.status === 'partial').length,
      unknownCalls: mainRows.filter(row => row.status === 'unknown').length,
      partialCalls: mainRows.filter(row => row.status === 'partial').length,
    };
    const summaryInfo = {
      calls: summaryRows.length,
      inputTokens: sumField(summaryRows, 'inputTokens'),
      outputTokens: sumField(summaryRows, 'outputTokens'),
      cachedTokens: sumField(summaryRows, 'cachedTokens'),
      cacheWriteTokens: sumField(summaryRows, 'cacheWriteTokens'),
      thoughtsTokens: sumField(summaryRows, 'thoughtsTokens'),
    };
    return {
      requestId, ...mainSummary, main: mainSummary, summary: summaryInfo,
      estimated: false, updatedAt: rows.map(row => row.createdAt).filter(Boolean).sort().at(-1) || null,
    };
  }

  function latestSessionSummary(sessionId) {
    if (!sessionId) return null;
    const db = sqliteDb();
    let rows;
    if (db) {
      const latest = db.prepare('SELECT request_id FROM usage WHERE session_id = ? ORDER BY rowid DESC LIMIT 1').get(String(sessionId));
      if (!latest?.request_id) return null;
      rows = list({ requestId: latest.request_id, sessionId });
    } else {
      rows = [...memory.values()].filter(row => row.sessionId === String(sessionId));
      if (!rows.length) return null;
      const latest = rows.reduce((best, row) => (!best || row.createdAt >= best.createdAt ? row : best), null);
      rows = list({ requestId: latest.requestId, sessionId });
    }
    return summarizeRows(rows, rows[0]?.requestId || null);
  }

  return { record, list, latestSessionSummary };
}


function createUsageCallbacks({ ctx = {}, purpose = 'main', round = 0, recordUsage = null, maxPosts = Infinity } = {}) {
  let posts = 0;
  const startedAt = new Map();
  const record = row => {
    try { recordUsage?.(row); } catch (error) { console.warn('[agy-lab] Bot usage:', error?.message || error); }
  };
  return {
    get posts() { return posts; },
    onPost() {
      posts += 1;
      if (posts > maxPosts) {
        const error = new Error('已阻止本次额外模型请求。');
        error.code = 'BOT_TOO_MANY_POSTS';
        throw error;
      }
      startedAt.set(posts, Date.now());
      record({
        event: 'post', requestId: ctx.requestId, purpose, round, attempt: posts,
        modelHash: ctx.modelHash,
      });
    },
    onUsage(counts, cacheWrite) {
      const attempt = Math.max(1, posts || 1);
      record({
        event: 'usage', requestId: ctx.requestId, purpose, round, attempt,
        modelHash: ctx.modelHash,
        inputTokens: counts?.promptTokenCount,
        outputTokens: counts?.outputTokenCount ?? counts?.candidatesTokenCount,
        cachedTokens: counts?.cachedContentTokenCount,
        cacheWriteTokens: cacheWrite ?? counts?.cacheWriteTokens,
        thoughtsTokens: counts?.thoughtsTokenCount,
        durationMs: startedAt.has(attempt) ? Date.now() - startedAt.get(attempt) : undefined,
        estimated: false,
      });
    },
  };
}

module.exports = { createUsageStore, createUsageCallbacks };
