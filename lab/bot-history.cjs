'use strict';

// Multi-session history store and sanitized tool trace helpers for Master Bot.
// Pure Node module: no Electron or CLI imports.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const HISTORY_FILE = 'bot-history.json';
const MAX_SESSIONS = 20;
const MAX_MESSAGES_PER_SESSION = 60;
const MAX_REMOTE_MESSAGES = 60;
const DEFAULT_SESSION_ID = 'default';
const DEFAULT_TITLE = '新对话';

const SECRET_KEY_RE = /token|secret|password|key|cookie|auth/i;
const SECRET_VALUE_RE = /\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+\S+|gh[pousr]_[A-Za-z0-9]{12,}|xox[baprs]-[A-Za-z0-9-]+)\b/g;

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function readJson(file, fallback) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function sanitizeText(raw, maxLen = 160) {
  const clean = String(raw ?? '').replace(SECRET_VALUE_RE, '[redacted]').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

function collectArgPairs(args, prefix, depth, pairs) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return;
  for (const [rawKey, value] of Object.entries(args)) {
    if (value === undefined || value === null) continue;
    const key = prefix ? `${prefix}.${rawKey}` : rawKey;
    if (SECRET_KEY_RE.test(rawKey)) {
      pairs.push(`${key}=[redacted]`);
      continue;
    }
    if (typeof value === 'string') {
      const trimmed = value.replace(/\s+/g, ' ').trim();
      if (!trimmed) continue;
      const isSecret = SECRET_VALUE_RE.test(trimmed);
      SECRET_VALUE_RE.lastIndex = 0;
      const safe = isSecret ? '[redacted]' : trimmed;
      pairs.push(`${key}=${safe.length > 40 ? `${safe.slice(0, 39)}…` : safe}`);
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      pairs.push(`${key}=${value}`);
    } else if (Array.isArray(value)) {
      if (!value.length) continue;
      const preview = value.slice(0, 4).map(item => {
        if (typeof item === 'string') return item.length > 24 ? `${item.slice(0, 23)}…` : item;
        if (typeof item === 'number' || typeof item === 'boolean') return String(item);
        return '…';
      });
      pairs.push(`${key}=[${preview.join(', ')}${value.length > 4 ? ', …' : ''}]`);
    } else if (depth < 2) {
      collectArgPairs(value, key, depth + 1, pairs);
    }
  }
}

function formatArgsSummary(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return '';
  const pairs = [];
  collectArgPairs(args, '', 0, pairs);
  const joined = pairs.join(', ');
  return joined.length > 140 ? `${joined.slice(0, 139)}…` : joined;
}

function compactToolTrace(trace) {
  if (!Array.isArray(trace)) return [];
  return trace.map(item => {
    const ok = Boolean(item?.ok);
    const argsSummary = formatArgsSummary(item?.args);
    const rawSummary = ok
      ? (item?.summary && item.summary !== 'ok' && item.summary !== '完成' ? item.summary : '')
      : (item?.summary || '执行失败');
    const summary = rawSummary ? sanitizeText(rawSummary, 160) : '';
    return {
      name: item?.name || 'unknown',
      ok,
      ...(argsSummary ? { argsSummary } : {}),
      ...(summary ? { summary } : {}),
      ...(item?.cloneId ? { cloneId: item.cloneId } : {}),
      ...(item?.conversationId ? { conversationId: item.conversationId } : {}),
    };
  });
}

function titleFromText(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return DEFAULT_TITLE;
  return clean.length > 26 ? `${clean.slice(0, 25)}…` : clean;
}


function stableLegacyMessageId(sessionId, message, index) {
  if (message?.messageId) return String(message.messageId);
  const digest = crypto.createHash('sha256').update([
    String(sessionId || ''), String(index), String(message?.role || ''),
    String(message?.timestamp || ''), String(message?.text || ''),
  ].join('\u0000')).digest('hex').slice(0, 10);
  return `legacy-${sessionId}-${index + 1}-${digest}`;
}

function isDesktopMessage(msg) {
  return msg?.channel === 'desktop' || (!msg?.channel && (msg?.thread === 'desktop' || !msg?.thread));
}

function createBotHistoryStore(historyFile) {
  const saved = readJson(historyFile, { messages: [] });
  let messages = Array.isArray(saved.messages) ? saved.messages.slice() : [];
  const now = new Date().toISOString();

  let sessions = Array.isArray(saved.sessions)
    ? saved.sessions
        .filter(s => s && typeof s.id === 'string' && s.id)
        .map(s => ({
          id: s.id,
          generation: Number.isSafeInteger(s.generation) ? s.generation : 0,
          title: typeof s.title === 'string' && s.title.trim() ? s.title.trim() : DEFAULT_TITLE,
          createdAt: typeof s.createdAt === 'string' ? s.createdAt : now,
          updatedAt: typeof s.updatedAt === 'string' ? s.updatedAt : (typeof s.createdAt === 'string' ? s.createdAt : now),
        }))
    : [];

  if (!sessions.length) {
    sessions.push({ id: DEFAULT_SESSION_ID, title: DEFAULT_TITLE, createdAt: now, updatedAt: now });
  }

  const sessionIds = new Set(sessions.map(s => s.id));
  messages = messages.map(msg => {
    if (!msg || typeof msg !== 'object') return null;
    if (isDesktopMessage(msg)) {
      const sid = typeof msg.sessionId === 'string' && sessionIds.has(msg.sessionId)
        ? msg.sessionId
        : DEFAULT_SESSION_ID;
      return { ...msg, sessionId: sid };
    }
    return msg;
  }).filter(Boolean);

  let activeSessionId = typeof saved.activeSessionId === 'string' && sessionIds.has(saved.activeSessionId)
    ? saved.activeSessionId
    : sessions[0].id;

  function sortSessions(list) {
    return list.slice().sort((a, b) => {
      const diff = String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
      return diff || String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
    });
  }

  function pruneMessages() {
    const perSession = new Map();
    const remote = [];
    for (const msg of messages) {
      if (isDesktopMessage(msg)) {
        const sid = msg.sessionId || DEFAULT_SESSION_ID;
        if (!perSession.has(sid)) perSession.set(sid, []);
        perSession.get(sid).push(msg);
      } else {
        remote.push(msg);
      }
    }
    const next = [];
    for (const sid of sessionIds) {
      const rows = perSession.get(sid) || [];
      if (rows.length > MAX_MESSAGES_PER_SESSION) {
        next.push(...rows.slice(-MAX_MESSAGES_PER_SESSION));
      } else {
        next.push(...rows);
      }
    }
    const keptRemote = remote.length > MAX_REMOTE_MESSAGES ? remote.slice(-MAX_REMOTE_MESSAGES) : remote;
    messages = [...next, ...keptRemote];
  }

  function save() {
    pruneMessages();
    const slimSessions = sessions.map(({ id, title, createdAt, updatedAt, generation }) => ({ id, title, createdAt, updatedAt, generation }));
    writeJsonAtomic(historyFile, {
      version: 2,
      activeSessionId,
      sessions: slimSessions,
      messages,
    });
  }

  function findSession(sessionId) {
    return sessions.find(s => s.id === sessionId) || null;
  }

  function listSessions() {
    const counts = new Map();
    for (const msg of messages) {
      if (isDesktopMessage(msg)) {
        const sid = msg.sessionId || DEFAULT_SESSION_ID;
        counts.set(sid, (counts.get(sid) || 0) + 1);
      }
    }
    return sortSessions(sessions).map(s => ({
      id: s.id,
      title: s.title,
      generation: s.generation || 0,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      messageCount: counts.get(s.id) || 0,
    }));
  }

  function getDesktopMessages(sessionId = activeSessionId) {
    const target = sessionId && sessionIds.has(sessionId) ? sessionId : activeSessionId;
    return messages.filter(msg => isDesktopMessage(msg) && (msg.sessionId || DEFAULT_SESSION_ID) === target);
  }

  function getRemoteThreadMessages(thread) {
    return messages.filter(msg => !isDesktopMessage(msg) && (msg.thread ?? msg.channel) === thread);
  }

  function appendMessage(msg) {
    const entry = { ...msg };
    if (isDesktopMessage(entry)) {
      const sid = typeof entry.sessionId === 'string' && sessionIds.has(entry.sessionId)
        ? entry.sessionId
        : activeSessionId;
      entry.channel = 'desktop';
      entry.sessionId = sid;
      const stamp = entry.timestamp || new Date().toISOString();
      entry.timestamp = stamp;
      const session = findSession(sid);
      if (session) {
        session.updatedAt = stamp;
        if (entry.role === 'user' && (!session.title || session.title === DEFAULT_TITLE || session.title === '默认对话')) {
          session.title = titleFromText(entry.text);
        }
      }
    }
    messages.push(entry);
    save();
    return entry;
  }

  function createSession(title = '') {
    const stamp = new Date().toISOString();
    let id = `s-${crypto.randomUUID().slice(0, 8)}`;
    while (sessionIds.has(id)) id = `s-${crypto.randomUUID().slice(0, 8)}`;
    const cleanTitle = typeof title === 'string' && title.trim()
      ? title.trim().slice(0, 40)
      : DEFAULT_TITLE;
    const session = { id, title: cleanTitle, createdAt: stamp, updatedAt: stamp };
    sessions.push(session);
    sessionIds.add(id);
    activeSessionId = id;
    if (sessions.length > MAX_SESSIONS) {
      const ordered = sortSessions(sessions);
      const keepIds = new Set([activeSessionId, ...ordered.slice(0, MAX_SESSIONS - 1).map(s => s.id)]);
      sessions = sessions.filter(s => keepIds.has(s.id));
      for (const removedId of [...sessionIds]) {
        if (!keepIds.has(removedId)) sessionIds.delete(removedId);
      }
      messages = messages.filter(msg => !isDesktopMessage(msg) || keepIds.has(msg.sessionId || DEFAULT_SESSION_ID));
    }
    save();
    return { ...session };
  }

  function switchSession(sessionId) {
    if (typeof sessionId !== 'string' || !sessionIds.has(sessionId)) {
      throw new Error('未找到该对话。');
    }
    activeSessionId = sessionId;
    save();
    return activeSessionId;
  }

  function deleteSession(sessionId) {
    if (typeof sessionId !== 'string' || !sessionIds.has(sessionId)) return false;
    sessions = sessions.filter(s => s.id !== sessionId);
    sessionIds.delete(sessionId);
    messages = messages.filter(msg => !isDesktopMessage(msg) || (msg.sessionId || DEFAULT_SESSION_ID) !== sessionId);
    if (!sessions.length) {
      const stamp = new Date().toISOString();
      sessions.push({ id: DEFAULT_SESSION_ID, title: DEFAULT_TITLE, createdAt: stamp, updatedAt: stamp });
      sessionIds.add(DEFAULT_SESSION_ID);
      activeSessionId = DEFAULT_SESSION_ID;
    } else if (activeSessionId === sessionId) {
      activeSessionId = sortSessions(sessions)[0].id;
    }
    save();
    return true;
  }

  function clearSession(sessionId = activeSessionId) {
    const target = sessionIds.has(sessionId) ? sessionId : activeSessionId;
    messages = messages.filter(msg => !isDesktopMessage(msg) || (msg.sessionId || DEFAULT_SESSION_ID) !== target);
    const session = findSession(target);
    if (session) {
      session.generation = (session.generation || 0) + 1;
      session.title = DEFAULT_TITLE;
      session.updatedAt = new Date().toISOString();
    }
    save();
  }

  return {
    getActiveSessionId: () => activeSessionId,
    hasSession: id => typeof id === 'string' && sessionIds.has(id),
    listSessions,
    getDesktopMessages,
    getRemoteThreadMessages,
    appendMessage,
    createSession,
    switchSession,
    deleteSession,
    clearSession,
  };
}

module.exports = {
  HISTORY_FILE,
  MAX_SESSIONS,
  MAX_MESSAGES_PER_SESSION,
  MAX_REMOTE_MESSAGES,
  DEFAULT_SESSION_ID,
  DEFAULT_TITLE,
  writeJsonAtomic,
  readJson,
  sanitizeText,
  formatArgsSummary,
  compactToolTrace,
  stableLegacyMessageId,
  createBotHistoryStore,
};
