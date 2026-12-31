'use strict';

// In-memory, window-session independent temporary conversations.
// Nothing here is written to history, indexes, backups, or long-term memory.
const crypto = require('node:crypto');

function createTemporarySessionStore({ now = () => new Date().toISOString() } = {}) {
  const sessions = new Map();

  function create(title = '', { windowKey = 'default' } = {}) {
    let id = `tmp-${crypto.randomUUID().slice(0, 12)}`;
    while (sessions.has(id)) id = `tmp-${crypto.randomUUID().slice(0, 12)}`;
    const stamp = now();
    const session = {
      id, title: String(title || '').trim() || '临时对话', mode: 'temporary', temporary: true,
      projectId: null, projectName: null, generation: 0, revision: 1, createdAt: stamp, updatedAt: stamp, messages: [],
      windowKey: String(windowKey || 'default'),
    };
    sessions.set(id, session);
    return serialize(session);
  }

  function serialize(session) {
    const { messages, windowKey, ...meta } = session;
    return { ...meta, messageCount: messages.length };
  }

  function ownerOf(id) {
    return sessions.get(id)?.windowKey || null;
  }

  function touch(session) {
    session.revision += 1;
    session.updatedAt = now();
  }

  function has(id) {
    return typeof id === 'string' && sessions.has(id);
  }

  function get(id) {
    const session = sessions.get(id);
    return session ? serialize(session) : null;
  }

  function list(windowKey = null) {
    return [...sessions.values()]
      .filter(session => windowKey === null || session.windowKey === windowKey)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id))
      .map(serialize);
  }

  function messages(id) {
    const session = sessions.get(id);
    return session ? session.messages.map(message => ({ ...message })) : [];
  }

  function append(id, input = {}) {
    const session = sessions.get(id);
    if (!session) throw new Error('未找到该对话。');
    const seq = session.messages.length ? session.messages[session.messages.length - 1].seq + 1 : 1;
    const stamp = input.timestamp || now();
    const message = {
      messageId: input.messageId || `tmpmsg-${crypto.randomUUID().slice(0, 12)}`,
      seq, role: input.role === 'assistant' ? 'assistant' : 'user', text: String(input.text || ''),
      status: input.status || 'complete', requestId: input.requestId || undefined,
      timestamp: stamp, generation: session.generation, channel: 'desktop', sessionId: id,
      ...(input.replayBlocked ? { replayBlocked: true } : {}),
      ...(Array.isArray(input.toolTrace) && input.toolTrace.length ? { toolTrace: input.toolTrace } : {}),
    };
    session.messages.push(message);
    if (message.role === 'user' && (!session.title || session.title === '临时对话' || session.title === '新对话')) {
      const clean = message.text.replace(/\s+/g, ' ').trim();
      if (clean) session.title = clean.length > 26 ? `${clean.slice(0, 25)}…` : clean;
    }
    touch(session);
    return { ...message };
  }

  function page(id, { beforeSeq = null, limit = 50 } = {}) {
    const session = sessions.get(id);
    if (!session) throw new Error('未找到该对话。');
    const bounded = Math.max(1, Math.min(50, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 50));
    const boundary = beforeSeq === null || beforeSeq === undefined ? Infinity : Math.max(1, Math.floor(Number(beforeSeq)));
    const filtered = session.messages.filter(message => message.seq < boundary);
    const slice = filtered.slice(Math.max(0, filtered.length - bounded));
    const nextBeforeSeq = slice.length === bounded ? slice[0].seq : null;
    return {
      sessionId: id, messages: slice.map(message => ({ ...message })),
      nextBeforeSeq, hasMore: slice.length === bounded && filtered.length > slice.length, total: session.messages.length,
    };
  }

  function search(id, { query = '', limit = 8 } = {}) {
    const terms = String(query || '').toLowerCase().trim().split(/\s+/).filter(Boolean).slice(0, 8);
    const session = sessions.get(id);
    if (!session || !terms.length) return [];
    const size = Math.max(1, Math.min(20, Number(limit) || 8));
    return session.messages.filter(message => terms.every(term => message.text.toLowerCase().includes(term)))
      .slice(-size).reverse().map(message => ({
        messageId: message.messageId, sessionId: id, seq: message.seq, role: message.role,
        snippet: message.text.slice(0, 170), createdAt: message.timestamp, replayBlocked: false,
        projectId: null, projectName: null, temporary: true,
      }));
  }

  function clear(id) {
    const session = sessions.get(id);
    if (!session) throw new Error('未找到该对话。');
    session.messages = [];
    session.title = '临时对话';
    session.generation += 1;
    touch(session);
    return true;
  }

  function remove(id) {
    return sessions.delete(id);
  }

  function deleteWhere(predicate) {
    for (const [id, session] of [...sessions]) if (predicate(session)) sessions.delete(id);
  }

  function close() {
    sessions.clear();
  }

  return { kind: 'temporary', create, has, get, ownerOf, list, messages, append, page, search, clear, remove, deleteWhere, close };
}

module.exports = { createTemporarySessionStore };
