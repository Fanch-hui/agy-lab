'use strict';

// Opt-in Bot summary session: versioned checkpoints, read-only views, and single-POST guarded generation.
const {
  validateCheckpoint, renderSummaryText, parseStructured, continuousCompletedTurns,
  generateSummaryCandidate, SUMMARY_METHOD,
} = require('./bot-compaction.cjs');
const { cacheFor, digest } = require('./bot-recipient-auth.cjs');

const FATAL_SOURCE_REASONS = new Set(['source_changed', 'session_changed', 'checkpoint_changed']);

function codedError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function abortError() {
  const error = new Error('已停止生成。');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

function safeReason(reason) {
  const value = String(reason || 'failed').toLowerCase();
  return /^[a-z][a-z0-9_]{0,40}$/.test(value) ? value : 'failed';
}

function staleSourceError() {
  return codedError('当前对话上下文已变更，本请求已停止，请重新发送。', 'BOT_CONTEXT_STALE');
}

function createSummarySession({ checkpoints, historyStore } = {}) {
  function sqliteAvailable() {
    return historyStore?.getCurrentStore?.()?.kind === 'sqlite';
  }

  function loadValid({ sessionId, generation, messages, invalidate = false } = {}) {
    if (!sessionId || !sqliteAvailable()) return null;
    const stored = checkpoints.getCurrent(sessionId);
    if (!stored) return null;
    if (validateCheckpoint({ checkpoint: stored, sessionId, generation, messages })) return stored;
    if (invalidate) {
      try { checkpoints.invalidateSession(sessionId, stored.id); } catch { /* stale row stays unusable */ }
    }
    return null;
  }

  function rendered(checkpoint) {
    if (!checkpoint) return null;
    const structured = checkpoint.structured || parseStructured(checkpoint.summary);
    const text = structured ? renderSummaryText(structured) : '';
    if (!text) return null;
    return { ...checkpoint, summary: text };
  }

  function view(checkpoint) {
    if (!checkpoint) return null;
    const summary = rendered(checkpoint);
    if (!summary) return null;
    return {
      id: checkpoint.id, sessionId: checkpoint.sessionId, startSeq: checkpoint.startSeq,
      endSeq: checkpoint.endSeq, prevId: checkpoint.prevId || null,
      method: checkpoint.method || '', createdAt: checkpoint.createdAt || null,
      text: summary.summary,
    };
  }

  function enabledFor(connectionId, summaryConnections = []) {
    return Boolean(connectionId && Array.isArray(summaryConnections) && summaryConnections.includes(connectionId));
  }

  function deleteCurrent({ sessionId, expectedId } = {}) {
    if (typeof sessionId !== 'string' || !sessionId) {
      throw codedError('只能操作当前对话。', 'BOT_SESSION_MISMATCH');
    }
    if (typeof expectedId !== 'string' || !expectedId) {
      throw codedError('缺少摘要版本，请刷新后再删除。', 'BOT_CHECKPOINT_INVALID');
    }
    return checkpoints.deleteCurrent(sessionId, expectedId);
  }

  async function maybeSummarize({
    sessionId, generation, namespace = sessionId, connection, rHash, signal = null, requestId = '',
    generateFn, ctx = {}, priorMessages = [], checkpoint = null, contextPlan,
    isEnabled = () => false, assemblePlan, recordUsage = null,
    emitProgress = () => {}, updateRequest = () => {}, validator = null,
  } = {}) {
    const plan = contextPlan?.plan || {};
    const targetEndSeq = Number(plan.prefixEndSeq || 0);
    if (!sqliteAvailable() || !isEnabled() || !plan.overThreshold || targetEndSeq <= 0) {
      return { attempted: false };
    }
    const plannedTurns = continuousCompletedTurns(priorMessages, {
      afterSeq: checkpoint?.endSeq || 0, upToSeq: targetEndSeq,
    });
    if (!plannedTurns.length) return { attempted: false };
    const startSeq = plannedTurns[0].startSeq;
    const endSeq = plannedTurns.at(-1).endSeq;
    const historySignature = list => digest('bot-summary-history', ...(Array.isArray(list) ? list : []).map(message => [
      message.messageId || '', Number(message.seq) || 0, message.role || '', message.status || 'complete',
      message.replayBlocked ? 1 : 0, message.requestId || '', Number(message.generation || 0),
      digest(String(message.text || '')),
    ].join(':')));
    const expectedHistory = historySignature(priorMessages);

    function notify(status, detail = {}) {
      const step = { kind: 'summary', status, ...detail };
      try { updateRequest?.({ liveStep: { ...step } }); } catch { /* best effort */ }
      const emitted = { type: 'summary_progress', status };
      if (detail.startSeq) emitted.startSeq = detail.startSeq;
      if (detail.endSeq) emitted.endSeq = detail.endSeq;
      if (detail.reason) emitted.reason = safeReason(detail.reason);
      try { emitProgress?.(emitted); } catch { /* best effort */ }
    }
    function stopWithAbort() {
      notify('failed', { reason: 'aborted' });
      throw abortError();
    }
    function fail(reason) {
      notify('failed', { reason });
      return { attempted: true, reason, plan: contextPlan, checkpoint };
    }

    notify('running', { startSeq, endSeq });
    const summaryCache = cacheFor(connection, rHash, JSON.stringify(['summary', namespace, generation]), false);
    const summaryResult = await generateSummaryCandidate({
      generateFn, connection, signal, messages: priorMessages, sessionId,
      generation, previousCheckpoint: checkpoint, budget: contextPlan.budget,
      cache: summaryCache, ctx, recordUsage, targetEndSeq: endSeq,
    });
    if (signal?.aborted || summaryResult.aborted) stopWithAbort();
    try {
      await validator?.validateBeforeRound();
    } catch (error) {
      notify('failed', { reason: error?.code || 'stale' });
      throw error;
    }
    if (signal?.aborted) stopWithAbort();
    if (!summaryResult.ok) return fail(summaryResult.reason);

    const candidate = summaryResult.candidate;
    const pendingCheckpoint = {
      id: 'cp-preview', sessionId, startSeq: candidate.startSeq, endSeq: candidate.endSeq,
      sourceVersion: candidate.sourceVersion, prevId: checkpoint?.id || null,
      summary: candidate.summary, structured: candidate.structured,
      method: candidate.method || SUMMARY_METHOD,
    };

    function freshPrefixMessages() {
      const fresh = historyStore.getDesktopMessages(sessionId) || [];
      return requestId ? fresh.filter(message => String(message.requestId || '') !== String(requestId)) : fresh;
    }

    function syncInspect() {
      if (signal?.aborted) return { ok: false, aborted: true, reason: 'aborted' };
      if (!isEnabled()) return { ok: false, reason: 'disabled' };
      if (validator) {
        try {
          validator.checkLocal('BOT_PROJECT_UNAVAILABLE');
          validator.checkDirectory();
        } catch (error) {
          return { ok: false, error, reason: error?.code || 'stale' };
        }
      }
      const info = historyStore.sessionInfo?.(sessionId);
      if (!info || Number(info.generation || 0) !== Number(generation || 0)) {
        return { ok: false, reason: 'session_changed' };
      }
      const current = checkpoints.getCurrent(sessionId);
      if ((current?.id || null) !== (checkpoint?.id || null)
          || (current?.sourceVersion || '') !== (checkpoint?.sourceVersion || '')) {
        return { ok: false, reason: 'checkpoint_changed' };
      }
      const freshMessages = freshPrefixMessages();
      if (historySignature(freshMessages) !== expectedHistory || !validateCheckpoint({
        checkpoint: pendingCheckpoint, sessionId, generation: Number(generation || 0), messages: freshMessages,
      })) {
        return { ok: false, reason: 'source_changed' };
      }
      return { ok: true };
    }

    const precheck = syncInspect();
    if (!precheck.ok) {
      if (precheck.aborted) stopWithAbort();
      if (precheck.error) {
        notify('failed', { reason: precheck.reason });
        throw precheck.error;
      }
      if (FATAL_SOURCE_REASONS.has(precheck.reason)) {
        notify('failed', { reason: precheck.reason });
        throw staleSourceError();
      }
      return fail(precheck.reason);
    }

    const previewPlan = assemblePlan(pendingCheckpoint);
    if (!previewPlan?.stats?.checkpointIncluded) return fail('not_included');
    if (previewPlan.stats.overBudget) return fail('over_budget');
    if (!(Number(previewPlan.plan?.fullEstimate) < Number(contextPlan?.plan?.fullEstimate))) return fail('no_gain');

    let lastSync = { ok: true };
    let committed = null;
    try {
      committed = checkpoints.commit({
        sessionId, startSeq: candidate.startSeq, endSeq: candidate.endSeq,
        sourceVersion: candidate.sourceVersion, prevId: checkpoint?.id || null,
        summary: candidate.summary, method: candidate.method || SUMMARY_METHOD,
        validate: () => {
          lastSync = syncInspect();
          return Boolean(lastSync.ok);
        },
      });
    } catch (error) {
      if (signal?.aborted || lastSync?.aborted) stopWithAbort();
      if (lastSync?.error) {
        notify('failed', { reason: lastSync.reason });
        throw lastSync.error;
      }
      if (lastSync && lastSync.ok === false && FATAL_SOURCE_REASONS.has(lastSync.reason)) {
        notify('failed', { reason: lastSync.reason });
        throw staleSourceError();
      }
      if (error?.code === 'BOT_CHECKPOINT_STALE') {
        const reason = lastSync?.ok === false ? lastSync.reason : 'stale_summary';
        return fail(reason);
      }
      return fail('commit_failed');
    }
    if (!committed) return fail('commit_failed');
    if (previewPlan.checkpoint) {
      previewPlan.checkpoint = { ...previewPlan.checkpoint, id: committed.id };
    }
    notify('done', { startSeq: committed.startSeq, endSeq: committed.endSeq });
    return { attempted: true, committed, plan: previewPlan };
  }

  return { sqliteAvailable, loadValid, rendered, view, enabledFor, deleteCurrent, maybeSummarize };
}

module.exports = { createSummarySession, abortError, codedError };
