'use strict';

// Trusted main-process history scope, source resolution, and explicit reference selection.
// Renderers provide only opaque IDs; every read is rechecked against the current window session and verified project.
const { digest } = require('./bot-recipient-auth.cjs');
const { MAX_REFERENCES } = require('./bot-context-request.cjs');
const { sanitizeText, stableLegacyMessageId } = require('./bot-history.cjs');

const MAX_REFERENCE_ID = 160;
const MAX_CURSOR_LENGTH = 512;
const MAX_SOURCE_CHARS = 200000;

function codedError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function validateReferenceIds(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw codedError('引用列表格式无效。', 'BOT_REFERENCE_INVALID');
  if (raw.length > MAX_REFERENCES) throw codedError('最多选择 3 条引用。', 'BOT_REFERENCE_LIMIT');
  const ids = [];
  for (const value of raw) {
    if (typeof value !== 'string') throw codedError('引用标识格式无效。', 'BOT_REFERENCE_INVALID');
    const id = value.trim();
    if (!id) continue;
    if (id.length > MAX_REFERENCE_ID) throw codedError('引用标识格式无效。', 'BOT_REFERENCE_INVALID');
    if (!ids.includes(id)) ids.push(id);
  }
  if (ids.length > MAX_REFERENCES) throw codedError('最多选择 3 条引用。', 'BOT_REFERENCE_LIMIT');
  return ids;
}

function createHistoryAccess({ historyStore, tempSessions, listProjects = () => ({ projects: [] }) } = {}) {
  if (!historyStore || !tempSessions) throw new Error('缺少历史存储依赖。');

  function projects() {
    try {
      const result = listProjects();
      return Array.isArray(result?.projects) ? result.projects : [];
    } catch { return []; }
  }

  function verifiedProject(projectId) {
    if (typeof projectId !== 'string' || !projectId) return null;
    return projects().find(project => project?.id === projectId) || null;
  }

  function resolveCurrent({ activeSessionId, windowKey = 'default', sessionId = null } = {}) {
    if (!activeSessionId) throw new Error('请先选择或新建对话。');
    if (sessionId !== null && sessionId !== undefined && sessionId !== '' && sessionId !== activeSessionId) {
      throw codedError('只能操作当前对话。', 'BOT_SESSION_MISMATCH');
    }
    const key = String(windowKey || 'default');
    if (tempSessions.has(activeSessionId)) {
      if (tempSessions.ownerOf(activeSessionId) !== key) throw new Error('未找到该对话。');
      const session = tempSessions.get(activeSessionId);
      if (!session) throw new Error('未找到该对话。');
      return {
        sessionId: activeSessionId, temporary: true, session,
        generation: Number(session.generation || 0), windowKey: key,
      };
    }
    const session = historyStore.sessionInfo?.(activeSessionId);
    if (!session) throw new Error('未找到该对话。');
    return {
      sessionId: activeSessionId, temporary: false, session,
      generation: Number(session.generation || 0), windowKey: key,
    };
  }

  function usableMessage(message, session, temporary = false) {
    if (!message) return false;
    if (message.role !== 'user' && message.role !== 'assistant') return false;
    if (message.replayBlocked) return false;
    if (message.status && message.status !== 'complete') return false;
    if (message.channel && message.channel !== 'desktop') return false;
    if (message.requestStatus && message.requestStatus !== 'completed') return false;
    if (!temporary) {
      const currentGeneration = Number(session?.generation || 0);
      const messageGeneration = Number(message.generation || 0);
      if (messageGeneration !== currentGeneration) return false;
    }
    return Boolean(String(message.text || '').trim());
  }

  function toSource(message, session, { temporary = false, legacy = false, referenceable = true } = {}) {
    return {
      messageId: String(message.messageId || ''),
      sessionId: String(message.sessionId || ''),
      seq: Number(message.seq),
      role: message.role,
      text: String(message.text || '').slice(0, MAX_SOURCE_CHARS),
      createdAt: String(message.timestamp || message.createdAt || ''),
      projectId: temporary ? null : (session?.projectId || null),
      projectName: temporary ? null : (session?.projectName || null),
      sessionTitle: temporary ? (session?.title || '临时对话') : (session?.title || ''),
      temporary, legacy, referenceable,
      generation: Number(session?.generation || 0),
    };
  }

  function cleanResults(page, { referenceable = true } = {}) {
    const results = Array.isArray(page?.results) ? page.results : [];
    return {
      results: results.map(item => ({
        messageId: item.messageId, sessionId: item.sessionId, seq: Number(item.seq), role: item.role,
        snippet: sanitizeText(item.snippet, 180), createdAt: item.createdAt || '',
        projectId: item.projectId || null, projectName: item.projectName || null,
        sessionTitle: item.sessionTitle || '', temporary: Boolean(item.temporary),
        referenceable: item.referenceable === undefined ? referenceable : item.referenceable !== false,
      })),
      nextCursor: page?.nextCursor || null,
      hasMore: Boolean(page?.hasMore),
    };
  }

  function search({ activeSessionId, windowKey, sessionId = null, scope = 'session', query = '', cursor = null, limit = 8 } = {}) {
    const context = resolveCurrent({ activeSessionId, windowKey, sessionId });
    const normalizedScope = scope === 'project' ? 'project' : 'session';
    const size = Math.max(1, Math.min(30, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 8));
    const rawQuery = String(query || '').trim().slice(0, 300);
    if (cursor !== null && cursor !== undefined && cursor !== '') {
      if (typeof cursor !== 'string' || cursor.length > MAX_CURSOR_LENGTH) {
        throw codedError('搜索游标格式无效。', 'BOT_HISTORY_CURSOR_INVALID');
      }
    }
    if (!rawQuery) {
      return {
        results: [], nextCursor: null, hasMore: false, scope: normalizedScope,
        sessionId: context.sessionId, temporary: context.temporary,
      };
    }

    if (context.temporary) {
      if (normalizedScope === 'project') {
        return { results: [], nextCursor: null, hasMore: false, scope: normalizedScope, sessionId: context.sessionId, temporary: true };
      }
      const page = tempSessions.searchPage(context.sessionId, { query: rawQuery, limit: size, cursor });
      return { ...cleanResults(page), scope: normalizedScope, sessionId: context.sessionId, projectId: null, temporary: true };
    }

    if (normalizedScope === 'project') {
      const projectId = context.session?.projectId || '';
      if (!projectId) throw codedError('当前对话未绑定可用项目。', 'BOT_PROJECT_UNAVAILABLE');
      if (!verifiedProject(projectId)) throw codedError('当前对话绑定的项目不存在或不可用。', 'BOT_PROJECT_UNAVAILABLE');
      const page = historyStore.searchMessagesPage
        ? historyStore.searchMessagesPage({ query: rawQuery, projectId, limit: size, cursor })
        : { results: historyStore.searchMessages({ query: rawQuery, projectId, limit: size }), nextCursor: null, hasMore: false };
      return {
        ...cleanResults(page, { referenceable: historyStore.getStorageStatus?.().kind === 'sqlite' }),
        scope: normalizedScope, sessionId: context.sessionId, projectId, temporary: false,
      };
    }

    const page = historyStore.searchMessagesPage
      ? historyStore.searchMessagesPage({ query: rawQuery, sessionId: context.sessionId, limit: size, cursor })
      : { results: historyStore.searchMessages({ query: rawQuery, sessionId: context.sessionId, limit: size }), nextCursor: null, hasMore: false };
    return {
      ...cleanResults(page, { referenceable: historyStore.getStorageStatus?.().kind === 'sqlite' }),
      scope: normalizedScope, sessionId: context.sessionId,
      projectId: context.session?.projectId || null, temporary: false,
    };
  }

  function source({ activeSessionId, windowKey, sessionId = null, messageId = null } = {}) {
    const context = resolveCurrent({ activeSessionId, windowKey, sessionId });
    const unavailable = () => codedError('来源消息不存在、已失效或不在当前允许范围内。', 'BOT_HISTORY_SOURCE_UNAVAILABLE');
    if (typeof messageId !== 'string' || !messageId || messageId.length > MAX_REFERENCE_ID) throw unavailable();

    if (context.temporary) {
      const messages = tempSessions.messages(context.sessionId);
      const found = messages.find(message => message.messageId === messageId);
      if (!found || !usableMessage(found, context.session, true)) throw unavailable();
      return toSource({ ...found, sessionId: context.sessionId }, context.session, { temporary: true });
    }

    const storageKind = historyStore.getStorageStatus?.().kind || '';
    if (storageKind === 'sqlite' && typeof historyStore.getMessage === 'function') {
      const direct = historyStore.getMessage(messageId);
      if (!direct) throw unavailable();
      const sourceSessionId = String(direct.sessionId || '');
      if (!sourceSessionId) throw unavailable();
      let sourceSession = null;
      if (sourceSessionId === context.sessionId) {
        sourceSession = context.session;
      } else {
        const projectId = context.session?.projectId || '';
        const project = verifiedProject(projectId);
        if (!project || direct.projectId !== projectId) throw unavailable();
        sourceSession = historyStore.sessionInfo?.(sourceSessionId);
        if (!sourceSession || sourceSession.projectId !== projectId) throw unavailable();
      }
      if (!usableMessage(direct, sourceSession, false)) throw unavailable();
      return toSource({ ...direct, sessionId: sourceSessionId }, sourceSession, {});
    }

    if (storageKind === 'sqlite') throw unavailable();
    // Legacy JSON history is readable in the current session only and is never referenceable.
    const messages = historyStore.getDesktopMessages(context.sessionId) || [];
    const index = messages.findIndex((message, i) => stableLegacyMessageId(context.sessionId, message, i) === messageId);
    if (index < 0) throw unavailable();
    const message = messages[index];
    const candidate = {
      ...message, messageId, sessionId: context.sessionId,
      seq: Number.isFinite(Number(message.seq)) ? Number(message.seq) : index + 1,
    };
    if (!usableMessage(candidate, context.session, false)) throw unavailable();
    return toSource(candidate, context.session, { legacy: true, referenceable: false });
  }

  function resolveReferences(referenceIds, { activeSessionId, windowKey, sessionId = null } = {}) {
    const ids = validateReferenceIds(referenceIds);
    if (!ids.length) return { references: [], version: '' };
    const references = ids.map(messageId => source({ activeSessionId, windowKey, sessionId, messageId }));
    for (const item of references) {
      if (item.legacy || item.referenceable === false) {
        throw codedError('历史旧格式消息仅可查看，请先升级本地历史库后再引用。', 'BOT_REFERENCE_UNAVAILABLE');
      }
    }
    const version = `refs-${digest('bot-references', ...references.map(item => [
      item.messageId, item.sessionId, item.generation, item.role, item.seq, item.text.length, digest(item.text),
    ].join(':')))}`;
    return { references, version };
  }

  return { resolveCurrent, search, source, resolveReferences, verifiedProject };
}

module.exports = { createHistoryAccess, validateReferenceIds, MAX_REFERENCE_ID };
