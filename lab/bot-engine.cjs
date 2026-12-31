'use strict';

// Master Bot engine: request lifecycle, per-window sessions, memory commands, and model/tool orchestration.
// Pure Node module: no Electron or CLI imports.
const crypto = require('node:crypto');
const path = require('node:path');
const { DEFAULT_CONFIG, SYSTEM_INSTRUCTION, runSlashCommand } = require('./bot-commands.cjs');
const { createDesktopRequestTracker } = require('./bot-request.cjs');
const { iconDetailsFor } = require('./native-model-icons.cjs');
const {
  HISTORY_FILE, writeJsonAtomic, readJson, sanitizeText, compactToolTrace,
} = require('./bot-history.cjs');
const { createBotHistoryFacade } = require('./bot-history-storage.cjs');
const { createBotCache } = require('./bot-cache.cjs');
const { createBotMemoryService } = require('./bot-memory.cjs');
const { createTemporarySessionStore } = require('./bot-temp-sessions.cjs');
const { createToolResultStore } = require('./bot-tool-results.cjs');
const { createBotRequestStore } = require('./bot-request-store.cjs');
const { createUsageStore } = require('./bot-usage.cjs');
const { createSessionRegistry, normalizeWindowKey } = require('./bot-sessions.cjs');
const { createBotGeneration, isAbortError, stoppedReply } = require('./bot-generation.cjs');
const { isMemoryCommand, runMemoryCommand } = require('./bot-memory-commands.cjs');
const { buildRequestContext } = require('./bot-context-request.cjs');
const { createBotCheckpoints } = require('./bot-checkpoints.cjs');
const { createSummarySession } = require('./bot-summary-session.cjs');
const {
  digest, recipientHashOf, cacheFor, dataVersionOf,
  createRecipientChallenges, decideRecipientAccess,
} = require('./bot-recipient-auth.cjs');
const {
  normalizeSessionOptions, normalizeContextHint,
} = require('./bot-request-context.cjs');
const { createBotTaskLinks } = require('./bot-task-links.cjs');
const { createHistoryAccess, validateReferenceIds } = require('./bot-history-access.cjs');
const {
  memoryEntriesFor, loadTaskInfo, buildPreviewProjection, composeModelInput,
  connectionSignature, createSendValidator,
} = require('./bot-context-session.cjs');

const CONFIG_FILE = 'bot-config.json';
const MAX_EVENTS = 50;
const QUOTA_ALERT_COOLDOWN_MS = 60 * 60 * 1000;
const MONITOR_INTERVAL_MS = 15_000;

function createBotEngine({
  masterDir, botTools, listConnections = null, resolveConnection = null, generateFn = null,
} = {}) {
  const configFile = path.join(masterDir, CONFIG_FILE);
  const historyStore = createBotHistoryFacade({ masterDir });
  const tempSessions = createTemporarySessionStore();
  const toolResultStore = createToolResultStore();
  const requestStore = createBotRequestStore({ historyStore });
  const usageStore = createUsageStore({ historyStore });
  const checkpoints = createBotCheckpoints({ historyStore });
  const summarySession = createSummarySession({ checkpoints, historyStore });
  const taskLinks = createBotTaskLinks({ historyStore });
  reconcileTaskLinks();
  const historyAccess = createHistoryAccess({
    historyStore, tempSessions,
    listProjects: () => botTools?.listProjects?.() || { projects: [] },
  });
  const sessions = createSessionRegistry({ historyStore, tempSessions, historyAccess });
  const botCache = createBotCache();
  const generation = createBotGeneration({ botTools, generateFn, toolResultStore, botCache });

  const listeners = new Set();
  const events = [];
  const rateAlerts = new Map();
  const lastRunStates = new Map();
  const lastUsageBySession = new Map();
  const recipientChallenges = createRecipientChallenges();
  const localMarkers = new Map();
  let monitorTimer = null;
  let revision = 0;
  const desktopRequests = createDesktopRequestTracker();
  const memoryService = createBotMemoryService({
    historyFacade: historyStore,
    isProject: id => {
      try { return (botTools?.listProjects?.().projects || []).some(project => project.id === id); }
      catch { return false; }
    },
    onChange: () => { botCache.clear(); try { emitStateChanged(); } catch { /* during shutdown */ } },
  });

  function nextRevision() { revision += 1; return revision; }

  function reconcileTaskLinks() {
    const scheduler = botTools?.scheduler;
    if (!scheduler || typeof taskLinks.reconcile !== 'function') return;
    try {
      const jobs = scheduler.list?.() || [];
      const byId = new Map(jobs.map(job => [job.id, job]));
      taskLinks.reconcile(link => {
        const byOperation = scheduler.findByOperation?.(link.operationId);
        if (byOperation) return byOperation;
        if (link.jobId && byId.has(link.jobId)) return { ...byId.get(link.jobId), jobId: link.jobId };
        return null;
      });
    } catch (error) {
      console.warn('[agy-lab] Bot task link reconcile:', error?.message || error);
    }
  }
  function assertIdle() { if (desktopRequests.isBusy()) throw new Error('当前有生成中的回复，请等待完成或先停止。'); }

  function loadConfig() {
    const saved = readJson(configFile, {});
    return {
      connectionId: typeof saved.connectionId === 'string' && saved.connectionId ? saved.connectionId : null,
      reasoningEffort: typeof saved.reasoningEffort === 'string' ? saved.reasoningEffort : null,
      commandsOnly: Boolean(saved.commandsOnly),
      maxToolRounds: Number.isInteger(saved.maxToolRounds) && saved.maxToolRounds >= 1 && saved.maxToolRounds <= 12
        ? saved.maxToolRounds : DEFAULT_CONFIG.maxToolRounds,
      autoNotifyEvents: saved.autoNotifyEvents !== false,
      quotaAlertThreshold: typeof saved.quotaAlertThreshold === 'number' && saved.quotaAlertThreshold >= 0 && saved.quotaAlertThreshold <= 1
        ? saved.quotaAlertThreshold : DEFAULT_CONFIG.quotaAlertThreshold,
      summaryConnections: Array.isArray(saved.summaryConnections)
        ? [...new Set(saved.summaryConnections.filter(id => typeof id === 'string' && id))]
        : [],
    };
  }
  let config = loadConfig();

  function selectedEffort(conns, id) {
    if (!id || id !== config.connectionId || !config.reasoningEffort) return null;
    const row = conns.find(item => item.id === id);
    return row?.efforts?.includes(config.reasoningEffort) ? config.reasoningEffort : null;
  }

  function connectionState(conns) {
    const list = Array.isArray(conns) ? conns : [];
    const hasDirectory = typeof listConnections === 'function';
    if (config.commandsOnly) return { id: null, unavailable: false };
    if (config.connectionId) {
      const found = hasDirectory ? list.some(c => c.id === config.connectionId) : true;
      return found ? { id: config.connectionId, unavailable: false } : { id: null, unavailable: true };
    }
    return { id: list.length ? list[0].id : null, unavailable: false };
  }

  function emitStateChanged() { emitEvent({ type: 'state_changed' }, { persist: false }); }

  function emitEvent(event, { persist = true } = {}) {
    const entry = {
      ...event, source: event.source || 'bot', revision: nextRevision(),
      id: event.id || crypto.randomUUID().slice(0, 8),
      timestamp: event.timestamp || new Date().toISOString(),
    };
    const chatProcess = [
      'stream_delta', 'stream_reset', 'request_start', 'request_end', 'tool_call', 'tool_result', 'summary_progress',
    ].includes(entry.type);
    if (persist && !chatProcess) {
      events.push(entry);
      if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
    }
    for (const listener of [...listeners]) {
      try { listener(entry); } catch { /* listener error isolated */ }
    }
    return entry;
  }

  function emitChat(ctx, event, options = { persist: false }) {
    return emitEvent({
      ...event, source: 'bot', channel: ctx.channel, sessionId: ctx.sessionId ?? null,
      requestId: ctx.requestId, ...(ctx.windowKey ? { windowKey: ctx.windowKey } : {}),
    }, options);
  }

  function activeConnectionId() {
    const conns = typeof listConnections === 'function' ? (listConnections() || []) : [];
    return connectionState(conns).id;
  }

  function getState(windowKey) {
    const key = normalizeWindowKey(windowKey);
    const conns = typeof listConnections === 'function' ? (listConnections() || []) : [];
    const connection = connectionState(conns);
    const activeSessionId = sessions.activeSessionId(key);
    const temporary = Boolean(activeSessionId && sessions.isOwnedTemporary(activeSessionId, key));
    const activeInfo = activeSessionId ? sessions.info(activeSessionId, key) : null;
    const page = activeSessionId
      ? sessions.page(activeSessionId, { limit: 50 }, key)
      : { messages: [], nextBeforeSeq: null, hasMore: false, total: 0 };
    const snapshot = desktopRequests.snapshot();
    const activeRequest = snapshot && snapshot.windowKey === key ? snapshot : null;
    return {
      revision, windowKey: key,
      config: {
        ...config,
        summaryConnections: config.summaryConnections.slice(),
        summaryEnabled: Boolean(connection.id && config.summaryConnections.includes(connection.id)),
        reasoningEffort: selectedEffort(conns, connection.id),
        connectionId: connection.id, connectionUnavailable: connection.unavailable,
      },
      storage: historyStore.getStorageStatus?.() || null,
      memoryRevision: memoryService.getRevision(),
      jobs: botTools.scheduler?.list().map(({ id, title, status }) => ({ id, title, status })) || [],
      taskLinks: activeSessionId && !temporary ? taskLinks.listForSession(activeSessionId, { limit: 50 }) : [],
      connections: conns.map(c => {
        const iconDetails = iconDetailsFor(c);
        return {
          id: c.id, name: c.displayName || c.name || c.model || c.id, model: c.model || '', baseUrl: c.baseUrl || '',
          efforts: Array.isArray(c.efforts) ? c.efforts.slice() : [],
          ...(c.authType === 'siwc' ? { authType: 'siwc' } : {}),
          ...(iconDetails ? { iconDetails: { ...iconDetails } } : {}),
        };
      }),
      activeSessionId, temporary,
      sessions: sessions.list(key),
      messages: page.messages,
      history: {
        sessionId: activeSessionId, nextBeforeSeq: page.nextBeforeSeq ?? null,
        hasMore: Boolean(page.hasMore), total: Number(page.total || page.messages.length || 0),
        generation: Number(activeInfo?.generation || 0),
      },
      activeRequest, desktopBusy: desktopRequests.isBusy(),
      lastUsage: activeSessionId ? lastUsageForSession(activeSessionId) : null,
      events: events.slice(),
    };
  }

  function setConfig(patch = {}, windowKey = undefined) {
    const next = { ...config, summaryConnections: config.summaryConnections.slice() };
    if (Object.hasOwn(patch, 'connectionId')) {
      const value = patch.connectionId;
      if (value === null || value === '') { next.connectionId = null; next.commandsOnly = true; }
      else if (typeof value === 'string') { next.connectionId = value; next.commandsOnly = false; }
      else throw new Error('无效的模型连接标识。');
    }
    if (Object.hasOwn(patch, 'commandsOnly')) {
      next.commandsOnly = Boolean(patch.commandsOnly);
      if (next.commandsOnly) next.connectionId = null;
    }
    if (next.connectionId !== config.connectionId) next.reasoningEffort = null;
    if (Object.hasOwn(patch, 'reasoningEffort')) {
      const effort = patch.reasoningEffort;
      const row = listConnections?.()?.find(item => item.id === next.connectionId);
      if (effort !== null && (typeof effort !== 'string' || !row?.efforts?.includes(effort))) {
        throw new Error('当前模型不支持这个推理强度，请重新选择。');
      }
      next.reasoningEffort = effort;
    }
    if (Object.hasOwn(patch, 'autoNotifyEvents')) next.autoNotifyEvents = Boolean(patch.autoNotifyEvents);
    if (Object.hasOwn(patch, 'maxToolRounds')) {
      const n = Number(patch.maxToolRounds);
      if (!Number.isInteger(n) || n < 1 || n > 12) throw new Error('工具调用轮次需为 1 至 12 的整数。');
      next.maxToolRounds = n;
    }
    if (Object.hasOwn(patch, 'quotaAlertThreshold')) {
      const t = Number(patch.quotaAlertThreshold);
      if (!Number.isFinite(t) || t < 0 || t > 1) throw new Error('额度提醒阈值需在 0 到 1 之间。');
      next.quotaAlertThreshold = t;
    }
    if (Object.hasOwn(patch, 'summary')) {
      const summary = patch.summary;
      if (!summary || typeof summary !== 'object' || Array.isArray(summary)
          || Object.keys(summary).some(key => !['connectionId', 'enabled'].includes(key))
          || typeof summary.connectionId !== 'string' || !summary.connectionId
          || typeof summary.enabled !== 'boolean') {
        throw new Error('无效的摘要设置。');
      }
      if (summary.enabled && typeof listConnections === 'function') {
        const conns = listConnections() || [];
        if (!conns.some(c => c.id === summary.connectionId)) {
          throw new Error('模型连接不存在或不可用。');
        }
      }
      const set = new Set(next.summaryConnections);
      if (summary.enabled) set.add(summary.connectionId);
      else set.delete(summary.connectionId);
      next.summaryConnections = [...set];
    }
    writeJsonAtomic(configFile, next);
    config = next;
    emitStateChanged();
    return getState(windowKey);
  }

  function clearHistory(sessionId = null, windowKey = undefined) {
    assertIdle();
    const key = normalizeWindowKey(windowKey);
    const target = sessions.clear(sessionId, key);
    botCache.clear({ sessionId: target });
    lastUsageBySession.delete(target);
    taskLinks.deleteForSession(target);
    toolResultStore.clearAll();
    requestStore.clearLegacySession(target);
    emitStateChanged();
    return getState(key);
  }

  function createSession(title = '', options = {}, windowKey = undefined) {
    assertIdle();
    const key = normalizeWindowKey(windowKey ?? options?.windowKey);
    const normalized = normalizeSessionOptions(options, {
      hasSqlite: historyStore.getStorageStatus?.().kind === 'sqlite',
      listProjects: () => botTools?.listProjects?.() || { projects: [] },
    });
    sessions.create(title, normalized, key);
    emitStateChanged();
    return getState(key);
  }

  function switchSession(sessionId, windowKey = undefined) {
    assertIdle();
    const key = normalizeWindowKey(windowKey);
    sessions.switchTo(sessionId, key);
    emitStateChanged();
    return getState(key);
  }

  function deleteSession(sessionId, options = {}, windowKey = undefined) {
    assertIdle();
    const key = normalizeWindowKey(windowKey);
    sessions.remove(sessionId, options || {}, key);
    botCache.clear({ sessionId });
    lastUsageBySession.delete(sessionId);
    taskLinks.deleteForSession(sessionId);
    clearLocalMarkers((_markerKey, marker) => marker?.sessionId === sessionId);
    toolResultStore.clearAll();
    requestStore.clearLegacySession(sessionId);
    emitStateChanged();
    return getState(key);
  }

  function dismissEvents(ids = null) {
    if (Array.isArray(ids) && ids.length) {
      const drop = new Set(ids);
      for (let i = events.length - 1; i >= 0; i--) {
        if (drop.has(events[i].id) || drop.has(events[i].timestamp)) events.splice(i, 1);
      }
    } else {
      for (let i = events.length - 1; i >= 0; i--) {
        const type = events[i].type || '';
        if (type.startsWith('task_') || type === 'quota_alert') events.splice(i, 1);
      }
    }
    return { events: events.slice() };
  }

  function abort(target = undefined, windowKey = undefined) { return desktopRequests.abort(target, windowKey); }

  function lastUsageForSession(sessionId) {
    if (!sessionId) return null;
    if (lastUsageBySession.has(sessionId)) return lastUsageBySession.get(sessionId);
    try {
      const summary = usageStore.latestSessionSummary(sessionId);
      if (summary) lastUsageBySession.set(sessionId, summary);
      return summary || null;
    } catch (error) {
      console.warn('[agy-lab] Bot usage summary:', error?.message || error);
      return null;
    }
  }

  function refreshLastUsage(sessionId, requestId) {
    if (!sessionId || !requestId) return;
    try {
      const summary = usageStore.latestSessionSummary(sessionId);
      if (summary) lastUsageBySession.set(sessionId, summary);
    } catch (error) {
      console.warn('[agy-lab] Bot usage summary:', error?.message || error);
    }
  }

  function summaryEnabledFor(connectionId) {
    return summarySession.enabledFor(connectionId, config.summaryConnections);
  }

  function ownerKeyFor(key, scope, targetSessionId, temporary, thread) {
    if (scope === 'desktop') return `w:${key}:${temporary ? 'tmp' : 's'}:${targetSessionId}`;
    return `remote:${thread}`;
  }

  function clearLocalMarkers(predicate) {
    for (const [markerKey, marker] of [...localMarkers]) {
      if (predicate(markerKey, marker)) localMarkers.delete(markerKey);
    }
  }

  function duplicateResult(existing, sessionId) {
    if (!existing) return null;
    const base = { requestId: existing.requestId, ...(sessionId ? { sessionId } : {}), duplicate: true };
    if (existing.scopeKind === 'desktop') {
      const messages = requestStore.findMessagesByRequest(existing.requestId, 'desktop', sessionId);
      const assistant = messages.slice().reverse().find(message => message.role === 'assistant');
      if (existing.status === 'completed' && assistant) {
        return { ...base, reply: assistant.text, toolTrace: assistant.toolTrace || [], completed: true };
      }
      if (existing.status === 'completed' && !assistant) {
        return { ...base, localOnly: true, reply: '该请求已完成，未重复执行。' };
      }
      if (existing.status === 'running') return { ...base, reply: '该请求仍在生成中。', running: true };
      if (existing.status === 'aborted') return { ...base, reply: assistant?.text || '（已停止生成）', aborted: true };
      return {
        ...base, reply: '该请求上次未完成，未自动重放；请重新发送新请求。',
        interrupted: existing.status === 'interrupted', error: existing.error || '',
      };
    }
    return { ...base, localOnly: true, reply: existing.status === 'running' ? '该请求仍在处理中。' : '该请求已处理，未重复执行。' };
  }

  async function sendMessage({
    text, channel = 'desktop', senderId = 'local', chatId = '', accountId = '', topicId = '',
    signal = null, onDelta = null, contextHint = null, sessionId = null, requestId = null,
    windowKey = undefined, recipientChoice = null, recipientChallenge = null, referenceIds = [],
  } = {}) {
    const clean = typeof text === 'string' ? text.trim() : '';
    if (!clean) throw new Error('消息不能为空。');
    if (requestId !== undefined && requestId !== null && (typeof requestId !== 'string' || !requestId.trim())) {
      throw new Error('无效的请求标识。');
    }
    const scope = channel === 'desktop' ? 'desktop' : 'remote';
    const key = normalizeWindowKey(windowKey);
    let targetSessionId = null;
    let temporary = false;
    let thread = null;
    if (scope === 'desktop') {
      targetSessionId = sessions.resolve(sessionId, key);
      temporary = sessions.isOwnedTemporary(targetSessionId, key);
    } else {
      const base = [channel, senderId, chatId];
      thread = accountId || topicId ? JSON.stringify([...base, accountId || '', topicId || '']) : JSON.stringify(base);
    }
    const normalizedReferenceIds = scope === 'desktop' ? validateReferenceIds(referenceIds) : [];
    if (scope === 'desktop' && normalizedReferenceIds.length && targetSessionId !== sessions.activeSessionId(key)) {
      const error = new Error('只能为当前窗口对话的引用来源发送请求。');
      error.code = 'BOT_SESSION_MISMATCH';
      throw error;
    }
    const persistent = scope === 'desktop' && !temporary;
    const isLocal = isMemoryCommand(clean) || clean.startsWith('/');

    async function runLocalCommand() {
      const reqId = requestId || `req-${crypto.randomUUID().slice(0, 8)}`;
      const markerScopeKind = scope === 'desktop' ? 'desktop' : 'remote';
      const markerScopeId = scope === 'desktop' ? targetSessionId : thread;
      const markerKey = `${markerScopeKind}\u0000${markerScopeId}\u0000${reqId}`;
      if (temporary) {
        if (localMarkers.has(markerKey)) return { localOnly: true, duplicate: true, reply: '该请求已处理，未重复执行。', requestId: reqId, sessionId: targetSessionId };
        localMarkers.set(markerKey, { windowKey: key, sessionId: targetSessionId });
      } else {
        const reservation = requestStore.reserve({ requestId: reqId, scopeKind: markerScopeKind, scopeId: markerScopeId });
        if (!reservation.created) return duplicateResult(reservation.request, targetSessionId);
      }
      try {
        let result;
        if (isMemoryCommand(clean)) {
          const session = scope === 'desktop' && !temporary ? sessions.info(targetSessionId, key) : null;
          result = runMemoryCommand({
            text: clean, memoryService, session, sessionId: persistent ? targetSessionId : null,
            windowKey: key, requestId: reqId, scopeKind: temporary ? 'temporary' : scope, temporary,
          });
        } else if (temporary && clean !== '/help') {
          result = { reply: '临时对话仅支持普通问答，不执行管理或派发命令；请切回普通会话。' };
        } else {
          result = { reply: await runSlashCommand(clean, botTools, scope) };
        }
        if (result?.reply == null) throw new Error('未知的本地命令。');
        if (!temporary) {
          requestStore.finishMarker({ requestId: reqId, scopeKind: markerScopeKind, scopeId: markerScopeId, status: 'completed' });
        }
        return {
          reply: result.reply, toolTrace: [], requestId: reqId,
          ...(targetSessionId ? { sessionId: targetSessionId } : {}),
          ...(temporary ? { temporary: true } : {}),
          localOnly: true, ...(result.memoryDraft ? { memoryDraft: result.memoryDraft } : {}),
        };
      } catch (error) {
        const safe = sanitizeText(error?.message || String(error), 160) || '命令执行失败';
        if (!temporary) requestStore.finishMarker({ requestId: reqId, scopeKind: markerScopeKind, scopeId: markerScopeId, status: 'error', error: safe });
        throw error;
      }
    }

    if (isLocal) return runLocalCommand();

    let desktopEntry = null;
    if (persistent && requestId) {
      const existing = requestStore.get(requestId, 'desktop', targetSessionId);
      if (existing) return duplicateResult(existing, targetSessionId);
    }
    if (scope === 'desktop') {
      desktopEntry = desktopRequests.begin({ sessionId: targetSessionId, requestId, externalSignal: signal, windowKey: key });
    }
    const reqId = desktopEntry ? desktopEntry.requestId : (requestId || `req-${crypto.randomUUID().slice(0, 8)}`);
    const ctx = {
      channel, scope, sessionId: targetSessionId, requestId: reqId, toolSeq: 0, windowKey: key,
      storageScopeKind: scope === 'desktop' ? 'desktop' : 'remote', storageScopeId: scope === 'desktop' ? targetSessionId : thread,
      persistent, temporary, ownerKey: ownerKeyFor(key, scope, targetSessionId, temporary, thread), modelHash: '',
      sourceMessageId: null, sourceText: clean, generation: 0, dispatchBlockReason: '',
      tasks: persistent ? {
        beginDispatch: input => taskLinks.begin(input),
        finishDispatch: input => taskLinks.finish(input),
        reconcileOne: operationId => botTools?.scheduler?.findByOperation?.(operationId) || null,
        markUncertain: input => taskLinks.markUncertain(input),
      } : null,
    };
    const effectiveSignal = desktopEntry ? desktopEntry.controller.signal : (signal || new AbortController().signal);
    let terminal = false;
    let started = false;
    let userMessage = null;

    const appendDirect = (role, value, extra = {}) => {
      if (scope === 'desktop' && temporary) {
        if (!tempSessions.has(targetSessionId)) return null;
        return tempSessions.append(targetSessionId, {
          role, text: value, requestId: reqId, timestamp: new Date().toISOString(), ...extra,
        });
      }
      return historyStore.appendMessage({
        role, text: value, channel: scope === 'desktop' ? 'desktop' : channel,
        ...(thread ? { thread } : {}), requestId: reqId, timestamp: new Date().toISOString(), ...extra,
        ...(scope === 'desktop' ? { sessionId: targetSessionId } : {}),
      });
    };

    const finishRequest = (status, error = '', assistantPayload = null, failUserMessageId = null) => {
      if (terminal) return { assistantMessage: null };
      terminal = true;
      if (desktopEntry) desktopRequests.finish(desktopEntry);
      let assistantMessage = null;
      if (persistent) {
        const res = requestStore.finishWithAssistant({
          requestId: reqId, scopeKind: 'desktop', scopeId: targetSessionId, status, error,
          assistantMessage: assistantPayload, failUserMessageId,
        });
        assistantMessage = res.assistantMessage;
      } else if (assistantPayload) {
        assistantMessage = appendDirect('assistant', assistantPayload.text, assistantPayload);
      }
      if (scope === 'desktop') {
        emitChat(ctx, { type: 'request_end', status, ...(error ? { error: sanitizeText(error, 160) } : {}) });
      }
      return { assistantMessage };
    };

    try {
      const priorMessages = scope === 'desktop'
        ? sessions.messages(targetSessionId, key)
        : historyStore.getRemoteThreadMessages(thread);
      const session = scope === 'desktop' ? sessions.info(targetSessionId, key) : null;
      const sanitizedHint = await normalizeContextHint({
        rawHint: contextHint, session, scope, temporary,
        listProjects: () => botTools?.listProjects?.() || { projects: [] },
        listClones: () => botTools?.listCloneTargets?.() || [],
        listJobs: () => botTools?.scheduler?.list?.() || [],
      });
      const startMemoryRevision = memoryService.getRevision();
      const startGeneration = session?.generation || 0;
      ctx.generation = Number(startGeneration || 0);
      const taskInfo = persistent && session && session.mode !== 'temporary'
        ? loadTaskInfo({ taskLinks, scheduler: botTools?.scheduler, session, clean })
        : { text: '', candidates: [], unresolved: [], dispatchBlockReason: '' };
      const memoryEntries = memoryEntriesFor({ memoryService, session, temporary });
      const conns = typeof listConnections === 'function' ? (listConnections() || []) : [];
      const directoryConnection = conns.find(item => item.id === config.connectionId) || null;
      const connection = connectionState(conns);
      const activeConnId = connection.id;
      const reasoningEffort = selectedEffort(conns, activeConnId) ?? undefined;
      if (!activeConnId || typeof resolveConnection !== 'function' || typeof generateFn !== 'function') {
        const reply = connection.unavailable
          ? '当前选择的模型连接不可用，请重新选择后再发送。请在 Bot 模型菜单选择可用连接。'
          : '当前尚未配置主控 Bot 模型连接。请在 Bot 面板选择模型，或直接输入 /help 使用内置命令。';
        if (persistent) {
          const start = requestStore.beginWithUser({
            requestId: reqId, scopeId: targetSessionId,
            userMessage: { text: clean, status: 'complete' },
          });
          if (!start.created) {
            if (desktopEntry) desktopRequests.finish(desktopEntry);
            return duplicateResult(start.request, targetSessionId);
          }
          userMessage = start.userMessage;
        } else {
          userMessage = appendDirect('user', clean);
        }
        if (scope === 'desktop') {
          started = true;
          emitChat(ctx, { type: 'request_start', status: 'connecting' });
        }
        const res = finishRequest('completed', '', { text: reply, status: 'complete' });
        return { reply, toolTrace: [], requestId: reqId, ...(targetSessionId ? { sessionId: targetSessionId } : {}),
          assistantMessage: res.assistantMessage?.messageId || null };
      }

      // Freeze the activity signature before awaiting connection resolution so a
      // concurrent model/account swap cannot slip past the round validator.
      const baselineEntry = conns.find(item => item.id === activeConnId) || null;
      const baselineSignature = connectionSignature(baselineEntry);
      let resolved;
      try {
        resolved = await resolveConnection(activeConnId, effectiveSignal);
      } catch (error) {
        if (isAbortError(error, effectiveSignal)) {
          return {
            reply: stoppedReply(''), toolTrace: [], aborted: true, requestId: reqId,
            ...(targetSessionId ? { sessionId: targetSessionId } : {}),
          };
        }
        throw error;
      }
      if (effectiveSignal.aborted) {
        return {
          reply: stoppedReply(''), toolTrace: [], aborted: true, requestId: reqId,
          ...(targetSessionId ? { sessionId: targetSessionId } : {}),
        };
      }
      ctx.modelHash = digest('bot-model', resolved?.id || activeConnId, resolved?.model || '').slice(0, 12);
      const rHash = recipientHashOf({ ...resolved, id: resolved?.id || activeConnId });
      let isolated = false;
      let referenceState = { references: [], version: '' };
      const validator = createSendValidator({
        signal: effectiveSignal,
        snapshot: {
          persistent, startMemoryRevision, targetSessionId, startGeneration, session,
          scope, key, normalizedReferenceIds, temporary, activeConnId, baselineSignature, recipientHash: rHash,
        },
        services: {
          memoryService, historyStore, sessions, tempSessions, botTools,
          getIsolated: () => isolated, getReferenceState: () => referenceState,
          listConnections, connectionState, resolveConnection,
        },
      });
      validator.checkLocal('BOT_PROJECT_UNAVAILABLE');
      if (scope === 'desktop') validator.checkDirectory();
      if (scope === 'desktop') {
        referenceState = sessions.resolveReferences(normalizedReferenceIds, key, targetSessionId);
      }
      const sqliteHistory = scope === 'desktop' && persistent && !temporary && Boolean(session)
        && historyStore.getCurrentStore?.()?.kind === 'sqlite';
      let checkpoint = sqliteHistory
        ? summarySession.loadValid({
            sessionId: targetSessionId, generation: Number(startGeneration), messages: priorMessages, invalidate: true,
          })
        : null;
      let implicitGrant = false;
      if (persistent && session) {
        const oldMessages = priorMessages.filter(message => (!message.status || message.status === 'complete') && !message.replayBlocked);
        const hasOldData = oldMessages.length > 0 || memoryEntries.length > 0
          || Boolean(taskInfo.text) || Boolean(checkpoint)
          || taskInfo.candidates.length > 0 || referenceState.references.length > 0;
        const sourceNeedsGrant = referenceState.references.some(ref =>
          ref.sessionId !== targetSessionId && !requestStore.hasGrant(ref.sessionId, rHash));
        const alreadyGranted = requestStore.hasGrant(targetSessionId, rHash) && !sourceNeedsGrant;
        const suppliedAuth = (recipientChallenge !== null && recipientChallenge !== undefined)
          || (recipientChoice !== null && recipientChoice !== undefined);
        if (hasOldData || suppliedAuth) {
          const taskVersion = digest('bot-task-context', taskInfo.text || '');
          const dataVersion = dataVersionOf(
            targetSessionId, session, oldMessages, memoryEntries,
            [referenceState.version, taskVersion, checkpoint?.id || '', checkpoint?.sourceVersion || ''],
          );
          const binding = {
            recipientHash: rHash, windowKey: key, sessionId: targetSessionId, requestId: reqId,
            questionHash: digest('bot-question', clean), dataVersion, generation: Number(session.generation || 0),
            referencesVersion: referenceState.version,
          };
          const decision = decideRecipientAccess({
            hasOldData, alreadyGranted, recipientChallenge, recipientChoice,
            challenges: recipientChallenges, binding,
          });
          if (decision.action === 'cancel') {
            if (desktopEntry) desktopRequests.finish(desktopEntry);
            return { cancelled: true, requestId: reqId, sessionId: targetSessionId };
          }
          if (decision.action === 'authorize') {
            if (desktopEntry) desktopRequests.finish(desktopEntry);
            return {
              needsAuthorization: true, requestId: reqId, sessionId: targetSessionId, challenge: decision.challenge,
              recipient: {
                id: directoryConnection?.id || activeConnId,
                name: directoryConnection?.name || directoryConnection?.displayName || resolved?.displayName || resolved?.model || '模型连接',
              },
              scope: {
                sessionId: targetSessionId, title: session.title || '新对话', mode: session.mode || 'normal',
                projectId: session.projectId || null, projectName: session.projectName || null,
                historyMessages: oldMessages.length, memoryEntries: memoryEntries.length,
                taskCount: taskInfo.candidates.length, references: referenceState.references.length,
              },
              options: ['once', 'session', 'cancel'],
              message: '即将首次向此模型连接发送当前对话的历史、长期记忆、任务信息或引用原文。请选择仅发送本次问题、允许本会话使用所列资料，或取消。',
            };
          }
          isolated = Boolean(decision.isolated);
          implicitGrant = Boolean(decision.implicitGrant);
        } else {
          implicitGrant = true;
        }
      }

      if (scope === 'desktop') {
        if (isolated) referenceState = { references: [], version: '' };
        else {
          const freshRefs = sessions.resolveReferences(normalizedReferenceIds, key, targetSessionId);
          if (freshRefs.version !== referenceState.version) {
            const error = new Error('引用来源已变更，请重新选择引用后发送。');
            error.code = 'BOT_CONTEXT_STALE';
            throw error;
          }
          referenceState = freshRefs;
        }
      }
      const modelInput = composeModelInput({ clean, sanitizedHint, isolated, boundProjectId: session?.projectId });
      ctx.dispatchBlockReason = !isolated && taskInfo.dispatchBlockReason ? taskInfo.dispatchBlockReason : '';
      ctx.isolated = isolated;
      const toolDeclarations = temporary || isolated ? [] : (botTools.getDeclarations(scope) || []);
      const namespace = JSON.stringify([scope, targetSessionId || thread, session?.createdAt, startGeneration]);
      const cache = cacheFor(resolved, rHash, namespace, isolated);
      const replay = referenceState.references.length ? null : botCache.bind(ctx, resolved, cache, toolDeclarations, baselineSignature);
      const buildContextPlanFor = cp => buildRequestContext({
        replay,
        priorMessages: isolated ? [] : priorMessages,
        currentText: modelInput, boundProjectId: isolated ? null : session?.projectId,
        memoryEntries: isolated ? [] : memoryEntries,
        references: isolated ? [] : referenceState.references,
        checkpoint: isolated ? null : summarySession.rendered(cp),
        taskContext: isolated || temporary ? '' : taskInfo.text,
        connection: resolved,
        systemInstruction: SYSTEM_INSTRUCTION,
        temporary,
        toolDeclarations,
      });
      let contextPlan = buildContextPlanFor(checkpoint);
      if (contextPlan.stats.overBudget) {
        if (desktopEntry) desktopRequests.finish(desktopEntry);
        const error = new Error('本次问题超出模型可用输入上限，已保留草稿。请缩短内容或减少附件后重试。');
        error.code = 'BOT_CONTEXT_TOO_LARGE';
        error.details = { estimate: contextPlan.stats.totalEstimate, availableInput: contextPlan.budget };
        throw error;
      }

      if (persistent) {
        const start = requestStore.beginWithUser({
          requestId: reqId, scopeId: targetSessionId,
          userMessage: { text: clean, status: 'complete' },
        });
        if (!start.created) {
          if (desktopEntry) desktopRequests.finish(desktopEntry);
          return duplicateResult(start.request, targetSessionId);
        }
        userMessage = start.userMessage;
        if (!isolated && implicitGrant) {
          requestStore.recordGrant(targetSessionId, rHash);
        }
      } else {
        userMessage = appendDirect('user', clean);
      }
      ctx.sourceMessageId = userMessage?.messageId || null;
      ctx.sourceText = clean;
      if (scope === 'desktop') {
        started = true;
        emitChat(ctx, { type: 'request_start', status: 'connecting' });
        if (desktopEntry) desktopRequests.update(desktopEntry, { status: 'connecting' });
      }
      const wrappedDelta = chunk => {
        if (effectiveSignal.aborted) return;
        if (typeof onDelta === 'function') { try { onDelta(chunk); } catch { /* ignore */ } }
        if (scope === 'desktop') {
          const partial = `${desktopEntry?.partial || ''}${chunk}`;
          if (desktopEntry) desktopRequests.update(desktopEntry, { partial, status: 'streaming', liveStep: null });
          emitChat(ctx, { type: 'stream_delta', delta: chunk }, { persist: false });
        }
      };
      const validateBeforeRound = () => validator.validateBeforeRound();
      const recordUsage = persistent ? row => {
        try {
          usageStore.record({ sessionId: targetSessionId, ...row });
          refreshLastUsage(targetSessionId, row.requestId);
          const usage = lastUsageBySession.get(targetSessionId);
          if (ctx.prefix && usage?.requestId === row.requestId) usage.prefix = ctx.prefix;
        } catch (error) {
          console.warn('[agy-lab] Bot usage:', error?.message || error);
        }
      } : null;
      if (sqliteHistory && !isolated && summaryEnabledFor(activeConnId)
          && contextPlan.plan?.overThreshold && Number(contextPlan.plan?.prefixEndSeq || 0) > 0) {
        const summaryOutcome = await summarySession.maybeSummarize({
          sessionId: targetSessionId, namespace,
          generation: Number(startGeneration),
          connection: resolved,
          rHash,
          signal: effectiveSignal,
          requestId: reqId,
          generateFn,
          ctx,
          priorMessages,
          checkpoint,
          contextPlan,
          isEnabled: () => summaryEnabledFor(activeConnId),
          assemblePlan: buildContextPlanFor,
          recordUsage,
          emitProgress: payload => emitChat(ctx, { type: 'summary_progress', ...payload }),
          updateRequest: desktopEntry
            ? patch => desktopRequests.update(desktopEntry, patch)
            : () => {},
          validator,
        });
        if (summaryOutcome?.committed) {
          checkpoint = summaryOutcome.committed;
          contextPlan = summaryOutcome.plan;
        }
      }
      const result = await generation.runToolRounds({
        connection: resolved, reasoningEffort, clean: modelInput, ctx, signal: effectiveSignal, onDelta: wrappedDelta,
        hint: isolated ? null : sanitizedHint, cache, maxToolRounds: config.maxToolRounds, contextPlan,
        updateRequest: desktopEntry ? patch => desktopRequests.update(desktopEntry, patch) : null,
        emitChat, validateBeforeRound, recordUsage,
      });
      if (scope !== 'desktop' && result.aborted) {
        return { ...result, toolTrace: [], requestId: reqId };
      }
      const trace = compactToolTrace(result.toolTrace);
      const assistantPayload = {
        text: result.reply, status: result.aborted ? 'aborted' : 'complete',
        ...(trace.length ? { toolTrace: trace } : {}),
      };
      const res = finishRequest(result.aborted ? 'aborted' : 'completed', '', assistantPayload);
      if (!result.aborted && res.assistantMessage && ctx.toolBatch && startMemoryRevision === memoryService.getRevision()) {
        replay?.remember(ctx.toolBatch);
      }
      return { ...result, toolTrace: trace, requestId: reqId, ...(targetSessionId ? { sessionId: targetSessionId } : {}),
        ...(temporary ? { temporary: true } : {}), ...(isolated ? { isolated: true } : {}),
        assistantMessage: res.assistantMessage?.messageId || null };
    } catch (error) {
      if (started && scope === 'desktop' && isAbortError(error, effectiveSignal)) {
        const reply = stoppedReply('');
        const res = finishRequest('aborted', '', { text: reply, status: 'aborted' });
        return { reply, toolTrace: [], aborted: true, requestId: reqId, sessionId: targetSessionId,
          assistantMessage: res.assistantMessage?.messageId || null };
      }
      const safeError = sanitizeText(error?.message || String(error), 160) || '执行失败';
      if (started || (persistent && userMessage)) {
        try { finishRequest('error', safeError, null, userMessage?.messageId || null); }
        catch (terminalError) {
          error.cause = terminalError;
        }
      } else if (desktopEntry) {
        desktopRequests.finish(desktopEntry);
      }
      throw error;
    } finally {
      if (desktopEntry) desktopRequests.finish(desktopEntry);
    }
  }

  async function pollEvents() {
    if (!botTools) return [];
    const emitted = [];
    try {
      const queue = botTools.scheduler;
      for (const event of await queue?.poll() || []) emitted.push(emitEvent(event));
      const managed = new Set(queue?.list().map(j => j.conversationId));
      const clusters = await botTools.listTasks({});
      for (const target of (clusters.targets || [])) {
        for (const conv of (target.conversations || [])) {
          if (managed.has(conv.id)) continue;
          const alertKey = `${target.cloneId}:${conv.id}`;
          const running = conv.runState === 'RUN_STATE_RUNNING' || conv.runState === 'RUN_STATE_CANCELLING';
          const prev = lastRunStates.get(alertKey);
          lastRunStates.set(alertKey, conv.runState);
          if (!running && conv.runState === 'RUN_STATE_IDLE' &&
              ['RUN_STATE_RUNNING', 'RUN_STATE_CANCELLING'].includes(prev)) {
            emitted.push(emitEvent({
              type: prev === 'RUN_STATE_CANCELLING' ? 'task_cancelled' : 'task_ended',
              cloneId: target.cloneId, cloneName: target.name, conversationId: conv.id, title: conv.title,
            }));
          }
        }
      }
      const quota = await botTools.getQuotaOverview();
      const threshold = config.quotaAlertThreshold;
      const stamp = Date.now();
      for (const acct of (quota.google || [])) {
        if (!acct.leasedBy || acct.remainingFraction === null) continue;
        if (acct.remainingFraction > threshold) continue;
        const alertKey = acct.email.toLowerCase();
        if (stamp - (rateAlerts.get(alertKey) || 0) < QUOTA_ALERT_COOLDOWN_MS) continue;
        rateAlerts.set(alertKey, stamp);
        emitted.push(emitEvent({
          type: 'quota_alert', email: acct.email, remainingPercent: acct.remainingPercent,
          cloneId: acct.leasedBy.cloneId, cloneLabel: acct.leasedBy.label,
        }));
      }
    } catch (error) { console.warn('[agy-lab] Bot monitor:', error.message); }
    return emitted;
  }

  function startMonitor(intervalMs = MONITOR_INTERVAL_MS) {
    if (monitorTimer) return;
    monitorTimer = setInterval(() => { void pollEvents(); }, intervalMs);
    monitorTimer.unref?.();
  }

  function stopMonitor() {
    if (!monitorTimer) return;
    clearInterval(monitorTimer);
    monitorTimer = null;
  }

  function contextPreview({
    sessionId = null, draft = '', connectionId = null, referenceIds = [], windowKey = undefined,
  } = {}) {
    const key = normalizeWindowKey(windowKey);
    const currentActive = sessions.activeSessionId(key);
    if (sessionId !== undefined && sessionId !== null && sessionId !== '' && sessionId !== currentActive) {
      const error = new Error('只能操作当前对话。');
      error.code = 'BOT_SESSION_MISMATCH';
      throw error;
    }
    const sid = currentActive;
    const session = sid ? sessions.info(sid, key) : null;
    const connections = typeof listConnections === 'function' ? (listConnections() || []) : [];
    const conn = connections.find(item => item.id === (connectionId || activeConnectionId())) || null;
    const temporary = Boolean(sid && sessions.isOwnedTemporary(sid, key));
    let sanitizedHint = null;
    if (session && !temporary && session.projectId) {
      const project = (botTools?.listProjects?.()?.projects || []).find(item => item.id === session.projectId);
      if (!project) {
        const error = new Error('当前对话绑定的项目不存在或不可用。');
        error.code = 'BOT_PROJECT_UNAVAILABLE';
        throw error;
      }
      sanitizedHint = { projectId: project.id };
    }
    const refs = sid
      ? sessions.resolveReferences(validateReferenceIds(referenceIds), key, sid)
      : { references: [], version: '' };
    const priorMessages = sid ? sessions.messages(sid, key) : [];
    const checkpoint = sid && !temporary && session
      ? summarySession.loadValid({
          sessionId: sid, generation: Number(session.generation || 0), messages: priorMessages, invalidate: false,
        })
      : null;
    const projection = buildPreviewProjection({
      session, temporary, draft, connection: conn, sanitizedHint,
      previewReplay: conn && !temporary && !refs.references.length
        ? declarations => botCache.preview(sid, key, connectionSignature(conn), declarations) : null,
      priorMessages,
      memoryService, taskLinks, scheduler: botTools?.scheduler, botTools,
      references: refs.references, checkpoint: summarySession.rendered(checkpoint),
    });
    const built = projection.built;
    const budget = built.budgetInfo;
    const checkpointMeta = checkpoint ? {
      id: checkpoint.id, sessionId: checkpoint.sessionId,
      startSeq: checkpoint.startSeq, endSeq: checkpoint.endSeq,
      prevId: checkpoint.prevId || null, method: checkpoint.method || '',
      createdAt: checkpoint.createdAt || null,
      included: Boolean(built.stats.checkpointIncluded),
    } : null;
    return {
      sessionId: sid, temporary, scope: projection.scope,
      ...built.stats, plan: built.plan, checkpoint: checkpointMeta,
      memoryEntries: projection.memoryEntries.map(item => ({
        id: item.id, version: item.version, topicKey: item.topicKey, content: item.content, scopeKind: item.scopeKind,
      })),
      budget, lastUsage: sid ? lastUsageForSession(sid) : null,
    };
  }

  function validatedCurrentSession(windowKey, sessionId, { requireExplicit = false } = {}) {
    const key = normalizeWindowKey(windowKey);
    const active = sessions.activeSessionId(key);
    const requested = typeof sessionId === 'string' && sessionId ? sessionId : null;
    if (requireExplicit && (!requested || !active || requested !== active)) {
      const error = new Error('只能操作当前对话。');
      error.code = 'BOT_SESSION_MISMATCH';
      throw error;
    }
    if (requested && requested !== active) {
      const error = new Error('只能操作当前对话。');
      error.code = 'BOT_SESSION_MISMATCH';
      throw error;
    }
    if (!active) return { key, active: null, session: null };
    const session = sessions.info(active, key);
    if (session && !sessions.isOwnedTemporary(active, key) && session.projectId) {
      const project = (botTools?.listProjects?.()?.projects || []).find(item => item.id === session.projectId);
      if (!project) {
        const error = new Error('当前对话绑定的项目不存在或不可用。');
        error.code = 'BOT_PROJECT_UNAVAILABLE';
        throw error;
      }
    }
    return { key, active, session };
  }

  function summaryGet(sessionId = null, windowKey = undefined) {
    const { active, session } = validatedCurrentSession(windowKey, sessionId);
    if (!active || !session || sessions.isOwnedTemporary(active, normalizeWindowKey(windowKey))
        || !summarySession.sqliteAvailable()) {
      return { sessionId: active || null, summary: null };
    }
    const messages = historyStore.getDesktopMessages(active) || [];
    const checkpoint = summarySession.loadValid({
      sessionId: active, generation: Number(session.generation || 0), messages, invalidate: false,
    });
    return { sessionId: active, summary: summarySession.view(checkpoint) };
  }

  function summaryDelete(input = {}, windowKey = undefined) {
    assertIdle();
    const source = input && typeof input === 'object' ? input : {};
    const { active, session } = validatedCurrentSession(windowKey, source.sessionId, { requireExplicit: true });
    const expectedId = typeof source.expectedId === 'string' && source.expectedId ? source.expectedId : null;
    if (!active || !session) {
      const error = new Error('只能操作当前对话。');
      error.code = 'BOT_SESSION_MISMATCH';
      throw error;
    }
    if (!expectedId) {
      const error = new Error('缺少摘要版本，请刷新后再删除。');
      error.code = 'BOT_CHECKPOINT_INVALID';
      throw error;
    }
    if (sessions.isOwnedTemporary(active, normalizeWindowKey(windowKey)) || !summarySession.sqliteAvailable()) {
      return { ok: true, deleted: false, sessionId: active };
    }
    const result = summarySession.deleteCurrent({ sessionId: active, expectedId });
    emitStateChanged();
    return { ...result, sessionId: active };
  }

  function clearHistoryBackup(windowKey = undefined) {
    assertIdle();
    const result = historyStore.clearMigrationBackup();
    emitStateChanged();
    return { ...result, state: getState(windowKey) };
  }

  function memoryCommit(input) {
    const result = memoryService.commit(input || {});
    toolResultStore.clearAll();
    return result;
  }

  function memoryForget(input) {
    const result = memoryService.forgetFromUser(input || {});
    toolResultStore.clearAll();
    return result;
  }

  function releaseWindow(windowKey) {
    const key = normalizeWindowKey(windowKey);
    const snapshot = desktopRequests.snapshot();
    if (snapshot && snapshot.windowKey === key && tempSessions.has(snapshot.sessionId)) {
      desktopRequests.abort({ sessionId: snapshot.sessionId, requestId: snapshot.requestId }, key);
    }
    recipientChallenges.deleteForWindow(key);
    clearLocalMarkers((_markerKey, marker) => marker?.windowKey === key);
    botCache.clear({ windowKey: key });
    sessions.releaseWindow(key);
    toolResultStore.deleteWhere(row => String(row.ownerKey).startsWith(`w:${key}:`));
  }

  return {
    getState, setConfig, clearHistory, sendMessage, pollEvents, startMonitor, stopMonitor,
    abort, createSession, switchSession, deleteSession, dismissEvents,
    releaseWindow,
    close: () => { stopMonitor(); botCache.clear(); tempSessions.close(); historyStore.close(); },
    upgradeHistory: (windowKey = undefined) => {
      assertIdle();
      const result = historyStore.upgradeHistory();
      if (result.ok) emitStateChanged();
      return { ...result, state: getState(windowKey) };
    },
    historyPage: (sessionId, opts, windowKey) => sessions.page(sessionId, opts, windowKey),
    searchHistory: (opts, windowKey) => sessions.search(opts, windowKey),
    historySource: (input, windowKey) => sessions.source(input || {}, windowKey),
    memoryList: opts => memoryService.list(opts || {}),
    memoryPrepare: input => memoryService.prepare(input || {}),
    memoryCommit, memoryForget,
    clearHistoryBackup,
    contextPreview,
    summaryGet,
    summaryDelete,
    usageOf: (requestId, sessionId = null) => usageStore.list({ requestId, sessionId }),
    getRecentEvents: () => events.slice(),
    onEvent: listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

module.exports = { createBotEngine, SYSTEM_INSTRUCTION, DEFAULT_CONFIG, compactToolTrace, recipientHashOf, cacheFor };
