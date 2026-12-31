'use strict';

// Bounded in-memory tool-result continuation store. Raw tool output is never written to disk.
const crypto = require('node:crypto');

const MAX_ITEM_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const TTL_MS = 24 * 60 * 60 * 1000;
const PREVIEW_CHARS = 6000;
const INLINE_THRESHOLD_CHARS = 8000;

function summarize(result) {
  const text = value => (typeof value === 'string' ? value.slice(0, 300) : value);
  const summary = {};
  for (const key of ['ok', 'error', 'message', 'cloneId', 'conversationId', 'jobId', 'status', 'count', 'testResult', 'reason']) {
    if (result && result[key] !== undefined) summary[key] = text(result[key]);
  }
  return summary;
}

function createToolResultStore({ now = () => Date.now() } = {}) {
  const items = new Map();

  function purgeExpired() {
    const stamp = now();
    for (const [id, row] of items) if (row.expiresAt <= stamp) items.delete(id);
  }

  function totalBytes() {
    let total = 0;
    for (const row of items.values()) total += row.sizeBytes;
    return total;
  }

  function pruneTo(neededBytes) {
    if (totalBytes() + neededBytes <= MAX_TOTAL_BYTES) return true;
    const rows = [...items.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt);
    for (const [id, row] of rows) {
      if (totalBytes() + neededBytes <= MAX_TOTAL_BYTES) break;
      items.delete(id);
      void row;
    }
    return totalBytes() + neededBytes <= MAX_TOTAL_BYTES;
  }

  function store(payload, { ownerKey, requestId } = {}) {
    purgeExpired();
    if (!ownerKey || !requestId) return { ok: false, error: '缺少工具结果的归属范围。' };
    const bytes = Buffer.byteLength(payload, 'utf8');
    if (bytes > MAX_ITEM_BYTES) return { ok: false, oversized: true, bytes };
    if (!pruneTo(bytes)) return { ok: false, storageFull: true, bytes };
    const resultId = `tr-${crypto.randomUUID().slice(0, 12)}`;
    const created = now();
    items.set(resultId, {
      resultId, ownerKey: String(ownerKey), requestId: String(requestId), payload,
      sizeBytes: bytes, createdAt: created, expiresAt: created + TTL_MS,
    });
    return { ok: true, resultId, sizeBytes: bytes, totalChars: payload.length };
  }

  function capture(result, meta) {
    const payload = JSON.stringify(result ?? null);
    if (payload.length <= INLINE_THRESHOLD_CHARS) return { result, stored: false };
    const saved = store(payload, meta);
    if (!saved.ok) {
      return {
        result: {
          ...summarize(result),
          _truncated: true, _complete: false,
          _reason: saved.oversized ? 'item_too_large' : 'storage_unavailable',
          _bytes: saved.bytes,
          _note: saved.oversized
            ? '工具结果超过单项 2 MiB，未保存完整内容；请缩小查询范围后重新查询。'
            : '工具结果过大且暂存空间不足；请缩小查询范围后重新查询。',
          _preview: payload.slice(0, PREVIEW_CHARS),
        },
        stored: false,
      };
    }
    return {
      result: {
        ...summarize(result),
        _resultId: saved.resultId, _totalChars: saved.totalChars, _returnedChars: PREVIEW_CHARS,
        _nextOffset: PREVIEW_CHARS, _truncated: true, _complete: false,
        _note: '结果过大，仅返回首段；可在本次请求内用 read_tool_result 按 resultId 与 offset 继续读取。',
        _preview: payload.slice(0, PREVIEW_CHARS),
      },
      stored: true, resultId: saved.resultId,
    };
  }

  function read({ resultId, offset = 0, limit = PREVIEW_CHARS } = {}, { ownerKey, requestId } = {}) {
    purgeExpired();
    const row = items.get(String(resultId || ''));
    if (!row || row.ownerKey !== String(ownerKey || '') || row.requestId !== String(requestId || '')) {
      const error = new Error('工具结果不存在、已过期或不属于当前请求。');
      error.code = 'TOOL_RESULT_NOT_FOUND';
      throw error;
    }
    const start = Math.max(0, Math.floor(Number(offset) || 0));
    const size = Math.max(1, Math.min(PREVIEW_CHARS, Math.floor(Number(limit) || PREVIEW_CHARS)));
    const content = row.payload.slice(start, start + size);
    const nextOffset = start + content.length;
    return {
      ok: true, resultId: row.resultId, offset: start, nextOffset,
      totalChars: row.payload.length, done: nextOffset >= row.payload.length,
      _complete: nextOffset >= row.payload.length, content,
    };
  }

  function deleteOwner(ownerKey) {
    if (!ownerKey) return;
    for (const [id, row] of items) if (row.ownerKey === ownerKey) items.delete(id);
  }

  function deleteWhere(predicate) {
    for (const [id, row] of items) if (predicate(row)) items.delete(id);
  }

  function clearAll() {
    items.clear();
  }

  return {
    capture, store, read, deleteOwner, deleteWhere, clearAll, purgeExpired,
    maxItemBytes: MAX_ITEM_BYTES, maxTotalBytes: MAX_TOTAL_BYTES, ttlMs: TTL_MS,
    _sizeForTests: () => items.size,
  };
}

module.exports = {
  createToolResultStore, MAX_ITEM_BYTES, MAX_TOTAL_BYTES, TTL_MS, PREVIEW_CHARS, INLINE_THRESHOLD_CHARS,
};
