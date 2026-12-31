'use strict';

const { createWireCacheObserver } = require('./wire-cache-observer.cjs');
const { estimateTokens, splitUnits, TOOL_SHRINK_RATIO } = require('./bot-context.cjs');
const { digest } = require('./bot-recipient-auth.cjs');

// Only retain complete, small, read-only batches in the current desktop process.
// Never revive a paged result handle or a tool that has since lost permission.
const READ_ONLY = new Set(['list_projects', 'list_clones', 'list_models', 'get_lab_settings', 'get_powertools_settings']);
const MAX_BYTES = 64 * 1024;
const TTL = 15 * 60 * 1000;

function eligibleIds(batch, allowed) {
  if (!batch.length || batch.length % 2) return false;
  const ids = new Set();
  for (let i = 0; i < batch.length; i += 2) {
    const calls = batch[i].parts.filter(p => p.functionCall);
    const results = batch[i + 1].parts;
    if (!calls.length || calls.length !== results.length) return false;
    for (const [j, part] of calls.entries()) {
      const { id, name } = part.functionCall;
      const result = results[j].functionResponse;
      if (!id || ids.has(id) || !READ_ONLY.has(name) || !allowed.has(name) || result?.id !== id || result.name !== name) return false;
      if (!result.response || result.response.ok === false || result.response._truncated || result.response._resultId) return false;
      ids.add(id);
    }
  }
  return [...ids];
}

// Prefer the current tool chain and conversation text when space or call ids conflict.
function pruneReplay(contents, calls, budget, fixedTokens) {
  const units = splitUnits(contents);
  const current = units.pop();
  const ids = new Set(calls.map(call => call.id).filter(Boolean));
  const crowded = fixedTokens + estimateTokens(contents) > Math.floor(budget * TOOL_SHRINK_RATIO);
  const history = units.flatMap(unit => {
    if (unit.length <= 2) return unit;
    const conflict = unit.some(item => item.parts.some(part => ids.has(part.functionCall?.id)));
    return crowded || conflict ? [unit[0], unit.at(-1)] : unit;
  });
  return [...history, ...current];
}

function createBotCache() {
  const turns = new Map();
  const observe = createWireCacheObserver();
  function remove(key) {
    clearTimeout(turns.get(key)?.timer);
    turns.delete(key);
  }

  // Preview never resolves credentials or reads result content.
  function preview(sessionId, windowKey, signature, declarations) {
    const key = digest(sessionId, windowKey, signature, JSON.stringify(declarations));
    return {
      read(requestId) {
        const entry = turns.get(requestId);
        if (entry?.previewKey === key) return { cost: entry.cost, ids: entry.ids };
      },
    };
  }

  function bind(ctx, connection, cache, declarations, signature) {
    if (!ctx.persistent || !cache) return null;
    const previewKey = digest(ctx.sessionId, ctx.windowKey, signature, JSON.stringify(declarations));
    const scope = digest(cache.session, previewKey,
      connection.authType === 'siwc' ? connection.siwcAccountId : connection.apiKey);
    const allowed = new Set(declarations.map(item => item.name));
    for (const [key, entry] of turns) {
      if (entry.sessionId === ctx.sessionId && entry.windowKey === ctx.windowKey && entry.scope !== scope) remove(key);
    }
    return {
      read(requestId) {
        const entry = turns.get(requestId);
        if (entry?.scope === scope) return { batch: entry.batch, ids: entry.ids, cost: entry.cost };
      },
      remember(batch) {
        const ids = eligibleIds(batch, allowed);
        if (!ids) return;
        const raw = JSON.stringify(batch);
        if (Buffer.byteLength(raw) > MAX_BYTES || /"(?:password|api[_-]?key|access[_-]?token|authorization|secret|cookie)"\s*:|Bearer\s+|\bsk-[\w-]{8,}/i.test(raw)) return;
        const key = ctx.requestId;
        remove(key);
        turns.set(key, {
          scope, previewKey, ids, cost: estimateTokens(raw) + 2, sessionId: ctx.sessionId, windowKey: ctx.windowKey,
          batch: JSON.parse(raw), timer: setTimeout(() => turns.delete(key), TTL).unref(),
        });
        if (turns.size > 16) remove(turns.keys().next().value);
      },
    };
  }

  function watch(wire, ctx, cache) {
    if (!ctx.persistent || !cache) return;
    const result = { generations: 1, postAttempts: 0 };
    const observer = observe(result, cache.session);
    const checkBudget = wire.prepare;
    wire.prepare = (payload, headers, body) => {
      checkBudget(payload);
      // Some transports prepare the final frame after their POST callback.
      if (payload.previous_response_id) {
        ctx.prefix = { incremental: true };
        return;
      }
      observer.prepare(payload, headers, body ?? JSON.stringify(payload));
      result.postAttempts++;
      observer.post();
      const item = result.wire?.at(-1);
      if (!item) return;
      ctx.prefix = {
        previousCount: item.previousCount ?? null, matched: item.matched ?? null,
        changes: item.prefixChanges || [], truncated: Boolean(item.truncated),
      };
    };
  }

  function clear({ sessionId, windowKey } = {}) {
    for (const [key, entry] of turns) {
      if (sessionId && entry.sessionId !== sessionId) continue;
      if (windowKey && entry.windowKey !== windowKey) continue;
      remove(key);
    }
  }

  return { bind, watch, clear, preview };
}

module.exports = { createBotCache, pruneReplay };
