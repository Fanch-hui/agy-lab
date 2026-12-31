'use strict';

// Sanitized per-request usage/accounting. Unknown fields remain null, never zero.
const MAX_MEMORY_REQUESTS = 128;

function createUsageStore({ historyStore } = {}) {
  const memory = new Map();

  function sqliteDb() {
    const store = historyStore?.getCurrentStore?.();
    if (store?.kind !== 'sqlite' || typeof store.getDatabase !== 'function') return null;
    return store.getDatabase();
  }

  function rowToUsage(row) {
    return {
      requestId: row.request_id, purpose: row.purpose, round: Number(row.round), attempt: Number(row.attempt),
      modelHash: row.model_hash || null,
      inputTokens: row.input_tokens == null ? null : Number(row.input_tokens),
      outputTokens: row.output_tokens == null ? null : Number(row.output_tokens),
      cachedTokens: row.cached_tokens == null ? null : Number(row.cached_tokens),
      cacheWriteTokens: row.cache_write_tokens == null ? null : Number(row.cache_write_tokens),
      thoughtsTokens: row.thoughts_tokens == null ? null : Number(row.thoughts_tokens),
      estimated: Boolean(row.estimated), durationMs: row.duration_ms == null ? null : Number(row.duration_ms),
      createdAt: row.created_at,
    };
  }

  function record(input = {}) {
    if (!input.requestId) return null;
    const key = [String(input.requestId), String(input.purpose || 'main'), Number(input.round) || 0, Number(input.attempt) || 0];
    const db = sqliteDb();
    if (db) {
      const existing = db.prepare('SELECT * FROM usage WHERE request_id = ? AND purpose = ? AND round = ? AND attempt = ?').get(...key);
      const pick = (value, column) => (value === undefined
        ? (existing ? existing[column] : null)
        : (Number.isFinite(Number(value)) ? Number(value) : null));
      db.prepare(`INSERT OR REPLACE INTO usage(request_id, purpose, round, attempt, model_hash, input_tokens, output_tokens,
        cached_tokens, cache_write_tokens, thoughts_tokens, estimated, duration_ms, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        key[0], key[1], key[2], key[3], input.modelHash || existing?.model_hash || null,
        pick(input.inputTokens, 'input_tokens'), pick(input.outputTokens, 'output_tokens'),
        pick(input.cachedTokens, 'cached_tokens'), pick(input.cacheWriteTokens, 'cache_write_tokens'),
        pick(input.thoughtsTokens, 'thoughts_tokens'), input.estimated ? 1 : 0,
        pick(input.durationMs, 'duration_ms'), existing?.created_at || new Date().toISOString(),
      );
      const saved = db.prepare('SELECT * FROM usage WHERE request_id = ? AND purpose = ? AND round = ? AND attempt = ?').get(...key);
      return saved ? rowToUsage(saved) : null;
    }
    const mapKey = key.join('\u0000');
    const previous = memory.get(mapKey) || { createdAt: new Date().toISOString() };
    const next = {
      requestId: key[0], purpose: key[1], round: key[2], attempt: key[3],
      modelHash: input.modelHash || previous.modelHash || null,
      inputTokens: input.inputTokens === undefined ? (previous.inputTokens ?? null) : input.inputTokens,
      outputTokens: input.outputTokens === undefined ? (previous.outputTokens ?? null) : input.outputTokens,
      cachedTokens: input.cachedTokens === undefined ? (previous.cachedTokens ?? null) : input.cachedTokens,
      cacheWriteTokens: input.cacheWriteTokens === undefined ? (previous.cacheWriteTokens ?? null) : input.cacheWriteTokens,
      thoughtsTokens: input.thoughtsTokens === undefined ? (previous.thoughtsTokens ?? null) : input.thoughtsTokens,
      estimated: Boolean(input.estimated), durationMs: input.durationMs === undefined ? (previous.durationMs ?? null) : input.durationMs,
      createdAt: previous.createdAt,
    };
    memory.set(mapKey, next);
    const requests = [...new Set([...memory.values()].map(row => row.requestId))];
    while (requests.length > MAX_MEMORY_REQUESTS) {
      const drop = requests.shift();
      for (const mapKeyToDrop of [...memory.keys()]) if (mapKeyToDrop.startsWith(`${drop}\u0000`)) memory.delete(mapKeyToDrop);
    }
    return { ...next };
  }

  function list(requestId) {
    if (!requestId) return [];
    const db = sqliteDb();
    if (db) {
      return db.prepare('SELECT * FROM usage WHERE request_id = ? ORDER BY round ASC, attempt ASC, purpose ASC')
        .all(String(requestId)).map(rowToUsage);
    }
    return [...memory.values()].filter(row => row.requestId === String(requestId))
      .sort((a, b) => a.round - b.round || a.attempt - b.attempt || a.purpose.localeCompare(b.purpose))
      .map(row => ({ ...row }));
  }

  return { record, list };
}

module.exports = { createUsageStore };
