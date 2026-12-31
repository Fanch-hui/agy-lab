'use strict';

// Per-window session selection plus temporary-session ownership. No disk writes live here.
function normalizeWindowKey(windowKey) {
  return typeof windowKey === 'string' && windowKey ? windowKey : 'default';
}

function createSessionRegistry({ historyStore, tempSessions, historyAccess = null } = {}) {
  const selections = new Map();

  function isOwnedTemporary(sessionId, windowKey) {
    const key = normalizeWindowKey(windowKey);
    return Boolean(typeof sessionId === 'string' && sessionId && tempSessions.has(sessionId)
      && tempSessions.ownerOf(sessionId) === key);
  }

  function activeSessionId(windowKey) {
    const key = normalizeWindowKey(windowKey);
    if (selections.has(key)) {
      const chosen = selections.get(key);
      if (chosen === '') return '';
      if (isOwnedTemporary(chosen, key) || historyStore.hasSession(chosen)) return chosen;
      selections.delete(key);
    }
    const persisted = historyStore.getActiveSessionId();
    selections.set(key, persisted || '');
    return persisted || '';
  }

  function resolve(sessionId, windowKey) {
    const key = normalizeWindowKey(windowKey);
    if (sessionId === undefined || sessionId === null) {
      const active = activeSessionId(key);
      if (!active) throw new Error('请先选择或新建对话。');
      return active;
    }
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('未找到该对话。');
    if (isOwnedTemporary(sessionId, key) || historyStore.hasSession(sessionId)) return sessionId;
    throw new Error('未找到该对话。');
  }

  function info(sessionId, windowKey) {
    if (isOwnedTemporary(sessionId, windowKey)) return tempSessions.get(sessionId);
    return historyStore.sessionInfo(sessionId);
  }

  function messages(sessionId, windowKey) {
    if (!sessionId) return [];
    if (isOwnedTemporary(sessionId, windowKey)) return tempSessions.messages(sessionId);
    return historyStore.getDesktopMessages(sessionId);
  }

  function list(windowKey) {
    const key = normalizeWindowKey(windowKey);
    return [...tempSessions.list(key), ...historyStore.listSessions()];
  }

  function create(title, options, windowKey) {
    const key = normalizeWindowKey(windowKey ?? options?.windowKey);
    if (options?.temporary === true) {
      const created = tempSessions.create(title || '', { windowKey: key });
      selections.set(key, created.id);
      return created;
    }
    const created = historyStore.createSession(title || '', {
      mode: options?.mode || 'normal', projectId: options?.projectId || null, projectName: options?.projectName || null,
    });
    const chosen = created?.id || historyStore.getActiveSessionId();
    if (key === 'default' && chosen) historyStore.switchSession(chosen);
    selections.set(key, chosen || '');
    return created || (chosen ? info(chosen, key) : null);
  }

  function switchTo(sessionId, windowKey) {
    const key = normalizeWindowKey(windowKey);
    if (isOwnedTemporary(sessionId, key)) {
      selections.set(key, sessionId);
    } else if (historyStore.hasSession(sessionId)) {
      if (key === 'default') historyStore.switchSession(sessionId);
      selections.set(key, sessionId);
    } else throw new Error('未找到该对话。');
    return sessionId;
  }

  function clear(sessionId, windowKey) {
    const key = normalizeWindowKey(windowKey);
    const target = sessionId === null || sessionId === undefined ? activeSessionId(key) : resolve(sessionId, key);
    if (!target) throw new Error('请先选择或新建对话。');
    if (isOwnedTemporary(target, key)) tempSessions.clear(target);
    else historyStore.clearSession(target);
    return target;
  }

  function remove(sessionId, options, windowKey) {
    const key = normalizeWindowKey(windowKey);
    if (!sessionId) throw new Error('未找到该对话。');
    let scopeId = sessionId;
    if (tempSessions.has(sessionId)) {
      if (tempSessions.ownerOf(sessionId) !== key) throw new Error('未找到该对话。');
      tempSessions.remove(sessionId);
    } else {
      if (!historyStore.deleteSession(sessionId, { removeMemories: options?.removeMemories === true })) throw new Error('未找到该对话。');
    }
    for (const [win, selected] of selections) {
      if (selected !== sessionId) continue;
      if (win === 'default') selections.delete(win);
      else selections.set(win, '');
    }
    return scopeId;
  }

  function currentTarget(sessionId, windowKey) {
    const key = normalizeWindowKey(windowKey);
    const active = activeSessionId(key);
    if (!active) throw new Error('请先选择或新建对话。');
    if (sessionId !== undefined && sessionId !== null && sessionId !== '' && sessionId !== active) {
      const error = new Error('只能操作当前对话。');
      error.code = 'BOT_SESSION_MISMATCH';
      throw error;
    }
    return { key, active };
  }

  function page(sessionId, opts, windowKey) {
    const { key, active } = currentTarget(sessionId, windowKey);
    if (isOwnedTemporary(active, key)) return tempSessions.page(active, opts || {});
    return historyStore.messagesPage(active, opts || {});
  }

  function search(opts, windowKey) {
    if (!historyAccess) throw new Error('历史检索不可用。');
    const key = normalizeWindowKey(windowKey);
    return historyAccess.search({
      activeSessionId: activeSessionId(key), windowKey: key,
      sessionId: opts?.sessionId || null,
      scope: opts?.scope === 'project' ? 'project' : 'session',
      query: opts?.query, cursor: opts?.cursor || null, limit: opts?.limit,
    });
  }

  function source(input, windowKey) {
    if (!historyAccess) throw new Error('历史原文不可用。');
    const key = normalizeWindowKey(windowKey);
    return historyAccess.source({
      activeSessionId: activeSessionId(key), windowKey: key,
      messageId: input?.messageId || null, sessionId: input?.sessionId || null, seq: input?.seq ?? null,
    });
  }

  function resolveReferences(referenceIds, windowKey, sessionId = null) {
    if (!historyAccess) return { references: [], version: '' };
    const key = normalizeWindowKey(windowKey);
    return historyAccess.resolveReferences(referenceIds, {
      activeSessionId: activeSessionId(key), windowKey: key, sessionId,
    });
  }

  function releaseWindow(windowKey) {
    const key = normalizeWindowKey(windowKey);
    selections.delete(key);
    tempSessions.deleteWhere?.(session => session.windowKey === key);
  }

  return {
    normalizeWindowKey, isOwnedTemporary, activeSessionId, resolve, info, messages, list,
    create, switchTo, clear, remove, page, search, source, resolveReferences, releaseWindow,
  };
}

module.exports = { createSessionRegistry, normalizeWindowKey };
