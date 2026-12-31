'use strict';

// Bot IPC handlers bound to the authenticated renderer window supplied by main.cjs.
const crypto = require('node:crypto');
const { SESSION_MODES } = require('./bot-request-context.cjs');
const { validateReferenceIds } = require('./bot-history-access.cjs');

const CHAT_EVENTS = new Set([
  'stream_delta', 'stream_reset', 'request_start', 'request_end', 'tool_call', 'tool_result', 'summary_progress',
]);

function sanitizeContextHintInput(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const hint = {};
  for (const key of ['targetCloneId', 'projectId', 'workspacePath', 'check']) {
    if (typeof raw[key] === 'string') hint[key] = raw[key];
  }
  for (const key of ['useWorktree', 'autoHandoff']) {
    if (typeof raw[key] === 'boolean') hint[key] = raw[key];
  }
  if (Array.isArray(raw.dependsOn)) {
    hint.dependsOn = raw.dependsOn.filter(value => typeof value === 'string').slice(0, 13);
  }
  return Object.keys(hint).length ? hint : null;
}

function createBotIpc({
  botEngine, botChannels, botTools, registerBot, broadcastUiEvent, sendToSender = null,
}) {
  const contexts = new Map();
  const keys = new WeakMap();

  function keyFor(context) {
    const webContents = context?.webContents;
    if (!webContents || webContents.isDestroyed?.()) return 'default';
    const existing = keys.get(webContents);
    if (existing && contexts.has(existing)) return existing;
    const key = `win-${crypto.randomBytes(8).toString('hex')}`;
    keys.set(webContents, key);
    contexts.set(key, { webContents });
    webContents.once?.('destroyed', () => {
      contexts.delete(key);
      try { botEngine.releaseWindow(key); } catch { /* window is already gone */ }
    });
    return key;
  }

  const scoped = handler => (context, ...args) => handler(keyFor(context), ...args);

  registerBot('bot-state', scoped(key => botEngine.getState(key)));
  registerBot('bot-config', scoped((key, patch) => botEngine.setConfig(patch || {}, key)));
  registerBot('bot-send', scoped((key, input) => {
    const args = typeof input === 'string' ? { text: input } : (input || {});
    return botEngine.sendMessage({
      text: args.text,
      channel: 'desktop', senderId: 'local',
      contextHint: sanitizeContextHintInput(args.contextHint),
      sessionId: args.sessionId === undefined ? null : args.sessionId,
      requestId: args.requestId || null,
      recipientChoice: typeof args.recipientChoice === 'string' ? args.recipientChoice : null,
      recipientChallenge: typeof args.recipientChallenge === 'string' ? args.recipientChallenge : null,
      referenceIds: validateReferenceIds(args.referenceIds),
      windowKey: key,
    });
  }));
  registerBot('bot-abort', scoped((key, target) => botEngine.abort(target || undefined, key)));
  registerBot('bot-clear', scoped((key, sessionId) => botEngine.clearHistory(sessionId === undefined ? null : sessionId, key)));
  registerBot('bot-new-session', scoped((key, input) => {
    if (input && typeof input === 'object') {
      if (input.temporary === true) return botEngine.createSession(input.title || '', { temporary: true }, key);
      const rawMode = input.mode === undefined || input.mode === null || input.mode === '' ? 'normal' : input.mode;
      if (!SESSION_MODES.has(rawMode)) throw new Error('无效的对话模式。');
      const options = rawMode === 'normal'
        ? { mode: 'normal' }
        : { mode: rawMode, ...(typeof input.projectId === 'string' ? { projectId: input.projectId } : {}) };
      return botEngine.createSession(typeof input.title === 'string' ? input.title : '', options, key);
    }
    return botEngine.createSession(typeof input === 'string' ? input : '', { mode: 'normal' }, key);
  }));
  registerBot('bot-switch-session', scoped((key, sessionId) => botEngine.switchSession(sessionId, key)));
  registerBot('bot-delete-session', scoped((key, sessionId, options) =>
    botEngine.deleteSession(sessionId, { removeMemories: options?.removeMemories === true }, key)));
  registerBot('bot-dismiss-events', scoped((_key, ids) => botEngine.dismissEvents(ids || null)));

  const structuredMemory = fn => input => {
    try {
      const result = fn(input || {});
      return result && typeof result === 'object' ? { ...result, ok: result.ok !== false } : { ok: true, result };
    } catch (error) {
      return {
        ok: false, code: error?.code || '', error: error?.message || String(error),
        current: error?.details?.current || null,
      };
    }
  };
  registerBot('bot-memory-list', scoped((_key, input) => {
    try {
      const opts = input && typeof input === 'object' ? { projectId: input.projectId || null, includeInactive: input.includeInactive !== false } : {};
      return { ok: true, ...botEngine.memoryList(opts) };
    } catch (error) { return { ok: false, code: error?.code || '', error: error?.message || String(error) }; }
  }));
  registerBot('bot-memory-prepare', scoped((key, input) => structuredMemory(() => {
    const source = input && typeof input === 'object' ? input : {};
    return botEngine.memoryPrepare({
      ...(source.id ? { id: source.id } : {}),
      ...(source.action ? { action: source.action } : {}),
      expectedVersion: source.expectedVersion,
      ...(source.scopeKind ? { scopeKind: source.scopeKind } : {}),
      ...(source.projectId ? { projectId: source.projectId } : {}),
      ...(source.topicKey !== undefined ? { topicKey: source.topicKey } : {}),
      ...(source.content !== undefined ? { content: source.content } : {}),
      ...(source.expiresAt !== undefined ? { expiresAt: source.expiresAt } : {}),
      ...(source.confirmReplace === true ? { confirmReplace: true } : {}),
      ...(source.sourceMessageId ? { sourceMessageId: source.sourceMessageId } : {}),
      ...(source.sessionId ? { sessionId: source.sessionId } : {}),
      ...(source.removeSource === true ? { removeSource: true } : {}),
      windowKey: key,
    });
  })()));
  registerBot('bot-memory-commit', scoped((key, input) => structuredMemory(() => {
    const source = input && typeof input === 'object' ? input : {};
    return botEngine.memoryCommit({
      draftId: source.draftId, operationId: source.operationId, windowKey: key,
    });
  })()));
  registerBot('bot-memory-forget', scoped((key, input) => structuredMemory(() => {
    const source = input && typeof input === 'object' ? input : {};
    return botEngine.memoryForget({
      id: source.id, expectedVersion: source.expectedVersion, operationId: source.operationId,
      removeSource: source.removeSource === true, windowKey: key,
    });
  })()));
  registerBot('bot-history-upgrade', scoped(key => botEngine.upgradeHistory(key)));
  registerBot('bot-history-page', scoped((key, sessionId, beforeSeq, limit) =>
    botEngine.historyPage(sessionId, { beforeSeq, limit }, key)));
  registerBot('bot-history-search', scoped((key, input) => {
    const source = input && typeof input === 'object' ? input : {};
    const query = typeof source.query === 'string' ? source.query : '';
    return botEngine.searchHistory({
      query,
      scope: source.scope === 'project' ? 'project' : 'session',
      ...(source.sessionId ? { sessionId: String(source.sessionId) } : {}),
      ...(typeof source.cursor === 'string' && source.cursor ? { cursor: source.cursor } : {}),
      ...(source.limit ? { limit: Number(source.limit) } : {}),
    }, key);
  }));
  registerBot('bot-history-source', scoped((key, input) => {
    const source = input && typeof input === 'object' ? input : {};
    return botEngine.historySource({
      messageId: typeof source.messageId === 'string' && source.messageId ? source.messageId : null,
      sessionId: typeof source.sessionId === 'string' && source.sessionId ? source.sessionId : null,
    }, key);
  }));
  registerBot('bot-context-preview', scoped((key, input) => {
    const source = input && typeof input === 'object' ? input : {};
    const payload = {
      sessionId: source.sessionId || null,
      draft: typeof source.draft === 'string' ? source.draft : '',
      connectionId: typeof source.connectionId === 'string' && source.connectionId ? source.connectionId : null,
      windowKey: key,
    };
    if (source.referenceIds !== undefined) payload.referenceIds = validateReferenceIds(source.referenceIds);
    return botEngine.contextPreview(payload);
  }));
  registerBot('bot-history-clear-backup', scoped(key => botEngine.clearHistoryBackup(key)));
  registerBot('bot-summary-get', scoped((key, sessionId) => botEngine.summaryGet(
    typeof sessionId === 'string' && sessionId ? sessionId : null, key,
  )));
  registerBot('bot-summary-delete', scoped((key, input) => {
    const source = input && typeof input === 'object' ? input : {};
    return botEngine.summaryDelete({
      ...(typeof source.sessionId === 'string' && source.sessionId ? { sessionId: source.sessionId } : {}),
      ...(typeof source.expectedId === 'string' && source.expectedId ? { expectedId: source.expectedId } : {}),
    }, key);
  }));
  registerBot('bot-channels-state', () => ({ channels: botChannels.getState(), audit: botChannels.readAuditLog(20) }));
  registerBot('bot-channel-save', (_ctx, type, patch) => botChannels.saveChannel(type, patch || {}));
  registerBot('bot-channel-toggle', (_ctx, type, enabled) => botChannels.toggleChannel(type, enabled));
  registerBot('bot-channel-test', (_ctx, type) => botChannels.testChannel(type));
  registerBot('bot-audit-log', (_ctx, limit = 50) => botChannels.readAuditLog(limit));

  const offBotEvent = botEngine.onEvent(event => {
    if (!event) return;
    if (event.windowKey && CHAT_EVENTS.has(event.type)) {
      const context = contexts.get(event.windowKey);
      if (!context || !sendToSender) return;
      try { sendToSender(context.webContents, 'agy-lab:bot-event', event); } catch { /* window closed */ }
      return;
    }
    broadcastUiEvent('agy-lab:bot-event', event);
  });
  const offChannels = botChannels.onChange?.(state => broadcastUiEvent('agy-lab:bot-channels-changed', state)) || null;

  return {
    dispose: () => {
      try { offBotEvent?.(); } catch { /* ignore */ }
      try { offChannels?.(); } catch { /* ignore */ }
      contexts.clear();
    },
  };
}

module.exports = { createBotIpc, CHAT_EVENTS };
