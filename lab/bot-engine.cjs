'use strict';

// Master Bot engine: multi-turn LLM tool-calling loop, persistent config/history,
// live streaming/abort, and proactive monitoring for task completion & quota alerts.
// Pure Node module: no Electron or CLI imports.
const crypto = require('node:crypto');
const path = require('node:path');
const { DEFAULT_CONFIG, SYSTEM_INSTRUCTION, runSlashCommand } = require('./bot-commands.cjs');
const { createDesktopRequestTracker } = require('./bot-request.cjs');
const { iconDetailsFor } = require('./native-model-icons.cjs');
const {
  HISTORY_FILE,
  writeJsonAtomic,
  readJson,
  sanitizeText,
  formatArgsSummary,
  compactToolTrace,
  createBotHistoryStore,
} = require('./bot-history.cjs');
const { createBotHistoryFacade } = require('./bot-history-storage.cjs');
const { createBotMemoryService } = require('./bot-memory.cjs');
const { assembleMessageList, shrinkToolResults, inputBudget, estimateTokens } = require('./bot-context.cjs');

const CONFIG_FILE = 'bot-config.json';
const MAX_EVENTS = 50;
const QUOTA_ALERT_COOLDOWN_MS = 60 * 60 * 1000;
const MONITOR_INTERVAL_MS = 15_000;
const MAX_CONTEXT_TURNS = 12;
const MAX_CONTEXT_CHARS = 16_000;

function buildContextContents(priorMessages, currentText) {
  const selected = [];
  let totalChars = 0;
  for (let i = (priorMessages || []).length - 1; i >= 0 && selected.length < MAX_CONTEXT_TURNS; i--) {
    const msg = priorMessages[i];
    const text = typeof msg?.text === 'string' ? msg.text.trim() : '';
    if (!text) continue;
    if (totalChars + text.length > MAX_CONTEXT_CHARS) break;
    selected.push({ role: msg.role === 'assistant' ? 'model' : 'user', text });
    totalChars += text.length;
  }
  selected.reverse();
  while (selected.length && selected[0].role === 'model') selected.shift();
  selected.push({ role: 'user', text: currentText });
  const merged = [];
  for (const item of selected) {
    const last = merged.at(-1);
    if (last && last.role === item.role) last.text += `\n\n${item.text}`;
    else merged.push({ role: item.role, text: item.text });
  }
  return merged.map(item => ({ role: item.role, parts: [{ text: item.text }] }));
}

function isAbortError(error, signal) {
  return Boolean(signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR');
}

function createBotEngine({
  masterDir,
  botTools,
  listConnections = null,
  resolveConnection = null,
  generateFn = null,
} = {}) {
  const configFile = path.join(masterDir, CONFIG_FILE);
  const historyFile = path.join(masterDir, HISTORY_FILE);
  const historyStore = createBotHistoryFacade({ masterDir });

  const listeners = new Set();
  const events = [];
  const rateAlerts = new Map();
  const lastRunStates = new Map();
  let monitorTimer = null;
  let revision = 0;
  const desktopRequests = createDesktopRequestTracker();
  const memoryService = createBotMemoryService({
    historyFacade: historyStore,
    isProject: id => {
      try { return (botTools?.listProjects?.().projects || []).some(project => project.id === id); }
      catch { return false; }
    },
  });

  function nextRevision() {
    revision += 1;
    return revision;
  }

  function assertIdle() {
    if (desktopRequests.isBusy()) throw new Error('当前有生成中的回复，请等待完成或先停止。');
  }

  function resolveDesktopSession(sessionId) {
    if (sessionId === undefined || sessionId === null) return historyStore.getActiveSessionId();
    if (typeof sessionId !== 'string' || !historyStore.hasSession(sessionId)) {
      throw new Error('未找到该对话。');
    }
    return sessionId;
  }

  function loadConfig() {
    const saved = readJson(configFile, {});
    return {
      connectionId: typeof saved.connectionId === 'string' && saved.connectionId ? saved.connectionId : null,
      commandsOnly: Boolean(saved.commandsOnly),
      maxToolRounds: Number.isInteger(saved.maxToolRounds) && saved.maxToolRounds >= 1 && saved.maxToolRounds <= 12
        ? saved.maxToolRounds : DEFAULT_CONFIG.maxToolRounds,
      autoNotifyEvents: saved.autoNotifyEvents !== false,
      quotaAlertThreshold: typeof saved.quotaAlertThreshold === 'number' && saved.quotaAlertThreshold >= 0 && saved.quotaAlertThreshold <= 1
        ? saved.quotaAlertThreshold : DEFAULT_CONFIG.quotaAlertThreshold,
    };
  }

  let config = loadConfig();

  function connectionState(conns) {
    const list = Array.isArray(conns) ? conns : [];
    const hasDirectory = typeof listConnections === 'function';
    if (config.commandsOnly) return { id: null, unavailable: false };
    if (config.connectionId) {
      const found = hasDirectory ? list.some(c => c.id === config.connectionId) : true;
      if (found) return { id: config.connectionId, unavailable: false };
      return { id: null, unavailable: true };
    }
    return { id: list.length ? list[0].id : null, unavailable: false };
  }

  function emitStateChanged() {
    emitEvent({ type: 'state_changed' }, { persist: false });
  }

  function emitEvent(event, { persist = true } = {}) {
    const entry = {
      ...event,
      source: event.source || 'bot',
      revision: nextRevision(),
      id: event.id || crypto.randomUUID().slice(0, 8),
      timestamp: event.timestamp || new Date().toISOString(),
    };
    const chatProcess = entry.type === 'stream_delta' || entry.type === 'stream_reset' ||
      entry.type === 'request_start' || entry.type === 'request_end' ||
      entry.type === 'tool_call' || entry.type === 'tool_result';
    if (persist && !chatProcess) {
      events.push(entry);
      if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
    }
    for (const listener of [...listeners]) {
      try { listener(entry); } catch { /* listener error isolated */ }
    }
    return entry;
  }

  function emitChat(context, event, options = { persist: false }) {
    return emitEvent({
      ...event,
      source: 'bot',
      channel: context.channel,
      sessionId: context.sessionId ?? null,
      requestId: context.requestId,
    }, options);
  }

  function activeConnectionId() {
    const conns = typeof listConnections === 'function' ? (listConnections() || []) : [];
    return connectionState(conns).id;
  }

  function getState() {
    const conns = typeof listConnections === 'function' ? (listConnections() || []) : [];
    const connection = connectionState(conns);
    return {
      revision,
      config: { ...config, connectionId: connection.id, connectionUnavailable: connection.unavailable },
      storage: historyStore.getStorageStatus?.() || null,
      memoryRevision: memoryService.getRevision(),
      jobs: botTools.scheduler?.list().map(({ id, title, status }) => ({ id, title, status })) || [],
      connections: conns.map(c => {
        const iconDetails = iconDetailsFor(c);
        return {
          id: c.id,
          name: c.displayName || c.name || c.model || c.id,
          model: c.model || '',
          baseUrl: c.baseUrl || '',
          ...(c.authType === 'siwc' ? { authType: 'siwc' } : {}),
          ...(iconDetails ? { iconDetails: { ...iconDetails } } : {}),
        };
      }),
      activeSessionId: historyStore.getActiveSessionId(),
      sessions: historyStore.listSessions(),
      messages: historyStore.getDesktopMessages(),
      activeRequest: desktopRequests.snapshot(),
      events: events.slice(),
    };
  }

  function setConfig(patch = {}) {
    if (Object.hasOwn(patch, 'connectionId')) {
      const value = patch.connectionId;
      if (value === null || value === '') {
        config.connectionId = null;
        config.commandsOnly = true;
      } else if (typeof value === 'string') {
        config.connectionId = value;
        config.commandsOnly = false;
      } else {
        throw new Error('无效的模型连接标识。');
      }
    }
    if (Object.hasOwn(patch, 'commandsOnly')) {
      config.commandsOnly = Boolean(patch.commandsOnly);
      if (config.commandsOnly) config.connectionId = null;
    }
    if (Object.hasOwn(patch, 'autoNotifyEvents')) config.autoNotifyEvents = Boolean(patch.autoNotifyEvents);
    if (Object.hasOwn(patch, 'maxToolRounds')) {
      const n = Number(patch.maxToolRounds);
      if (!Number.isInteger(n) || n < 1 || n > 12) throw new Error('工具调用轮次需为 1 至 12 的整数。');
      config.maxToolRounds = n;
    }
    if (Object.hasOwn(patch, 'quotaAlertThreshold')) {
      const t = Number(patch.quotaAlertThreshold);
      if (!Number.isFinite(t) || t < 0 || t > 1) throw new Error('额度提醒阈值需在 0 到 1 之间。');
      config.quotaAlertThreshold = t;
    }
    writeJsonAtomic(configFile, config);
    emitStateChanged();
    return getState();
  }

  function clearHistory(sessionId = null) {
    assertIdle();
    const target = resolveDesktopSession(sessionId);
    historyStore.clearSession(target);
    emitStateChanged();
    return getState();
  }

  function createSession(title = '', options = {}) {
    assertIdle();
    const mode = ['project', 'projectOnly'].includes(options?.mode) ? options.mode : 'normal';
    let projectId = null;
    let projectName = null;
    if (mode !== 'normal') {
      if (typeof options?.projectId !== 'string' || !options.projectId) throw new Error('请先选择已核验的项目。');
      const projects = botTools?.listProjects?.().projects || [];
      const match = projects.find(project => project.id === options.projectId);
      if (!match) throw new Error('该项目不存在或不可用。');
      projectId = match.id;
      projectName = match.name || match.id;
    }
    historyStore.createSession(title, { mode, projectId, projectName });
    emitStateChanged();
    return getState();
  }

  function switchSession(sessionId) {
    assertIdle();
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('未找到该对话。');
    historyStore.switchSession(sessionId);
    emitStateChanged();
    return getState();
  }

  function deleteSession(sessionId, options = {}) {
    assertIdle();
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('未找到该对话。');
    if (!historyStore.deleteSession(sessionId, { removeMemories: options?.removeMemories === true })) throw new Error('未找到该对话。');
    emitStateChanged();
    return getState();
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

  function abort(target = undefined) {
    return desktopRequests.abort(target);
  }

  function stoppedReply(text) {
    const partial = String(text || '').trim();
    return partial ? `${partial}\n\n（已停止生成）` : '（已停止生成）';
  }

  async function runToolRounds(connection, clean, ctx, signal, onDelta, priorMessages = [], hint, desktopEntry = null, memoryEntries = []) {
    const declarations = botTools.getDeclarations(ctx.scope);
    const built = assembleMessageList({
      priorMessages, currentText: clean, memoryEntries, connection,
      systemTokens: estimateTokens(SYSTEM_INSTRUCTION), toolsTokens: estimateTokens(declarations),
    });
    const contents = built.contents;
    const budget = built.stats.availableInput;
    const toolTrace = [];
    for (let round = 0; round < config.maxToolRounds; round++) {
      if (signal?.aborted) return { reply: stoppedReply(''), toolTrace, aborted: true };
      let textOut = '';
      const fnCalls = [];
      if (round > 0 && ctx.scope === 'desktop') {
        if (desktopEntry) desktopRequests.update(desktopEntry, { partial: '', liveStep: null, status: 'connecting' });
        emitChat(ctx, { type: 'stream_reset', round });
      }
      shrinkToolResults(contents, budget);
      const request = {
        systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
        contents,
        tools: [{ functionDeclarations: declarations }],
      };
      try {
        await generateFn({
          connection, request, signal,
          onChunk: chunk => {
            if (signal?.aborted) return;
            for (const candidate of (chunk?.candidates || [])) {
              for (const part of (candidate?.content?.parts || [])) {
                if (part?.text && !part.thought) {
                  textOut += part.text;
                  if (typeof onDelta === 'function') { try { onDelta(part.text); } catch { /* ignore */ } }
                } else if (part?.functionCall?.name) {
                  fnCalls.push({
                    ...(part.functionCall.id ? { id: part.functionCall.id } : {}),
                    name: part.functionCall.name,
                    args: part.functionCall.args || {},
                    ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
                  });
                }
              }
            }
          },
        });
      } catch (error) {
        if (isAbortError(error, signal)) {
          return { reply: stoppedReply(textOut), toolTrace, aborted: true };
        }
        throw error;
      }
      if (signal?.aborted) return { reply: stoppedReply(textOut), toolTrace, aborted: true };
      if (!fnCalls.length) return { reply: textOut.trim() || '（模型未返回文本内容）', toolTrace };
      const modelParts = [];
      if (textOut.trim()) modelParts.push({ text: textOut });
      for (const call of fnCalls) {
        modelParts.push({
          functionCall: {
            ...(call.id ? { id: call.id } : {}),
            name: call.name,
            args: call.args,
          },
          ...(call.thoughtSignature ? { thoughtSignature: call.thoughtSignature } : {}),
        });
      }
      contents.push({ role: 'model', parts: modelParts });
      const resultParts = [];
      for (const call of fnCalls) {
        if (signal?.aborted) return { reply: stoppedReply(textOut), toolTrace, aborted: true };
        if (call.name === 'dispatch_task' && hint) {
          if (hint.projectId) call.args.projectId = hint.projectId;
          if (hint.targetCloneId) call.args.cloneId = hint.targetCloneId;
          if (hint.useWorktree) call.args.useWorktree = true;
          if (hint.check) call.args.check = hint.check;
          call.args.autoHandoff = hint.autoHandoff === true;
          if (hint.dependsOn?.length) call.args.dependsOn = [...new Set([...hint.dependsOn, ...(call.args.dependsOn || [])])];
        }
        const toolCallId = ++ctx.toolSeq;
        const argsSummary = formatArgsSummary(call.args);
        if (desktopEntry) {
          desktopRequests.update(desktopEntry, {
            status: 'tools', liveStep: { kind: 'tool_call', name: call.name, toolCallId },
          });
        }
        emitChat(ctx, {
          type: 'tool_call', name: call.name, toolCallId,
          ...(argsSummary ? { argsSummary } : {}),
        });
        let result;
        let ok = true;
        try { result = await botTools.execute(call.name, call.args, { scope: ctx.scope }); }
        catch (error) { ok = false; result = { ok: false, error: error.message }; }
        if (result?.ok === false) ok = false;
        const okSummary = ok
          ? (result?.message || result?.testResult || (result?.count != null ? `${result.count} 项` : 'ok'))
          : (result?.error || '执行失败');
        const safeSummary = ok ? sanitizeText(okSummary, 160) : sanitizeText(result?.error || okSummary || '执行失败', 160);
        toolTrace.push({
          name: call.name,
          ok,
          args: call.args,
          summary: okSummary,
          ...(result?.cloneId ? { cloneId: result.cloneId } : {}),
          ...(result?.conversationId ? { conversationId: result.conversationId } : {}),
        });
        if (desktopEntry) {
          desktopRequests.update(desktopEntry, {
            status: signal?.aborted ? 'stopping' : 'streaming',
            liveStep: { kind: 'tool_result', name: call.name, ok, toolCallId },
          });
        }
        emitChat(ctx, {
          type: 'tool_result', name: call.name, toolCallId, ok,
          ...(safeSummary ? { summary: safeSummary } : {}),
        });
        resultParts.push({
          functionResponse: {
            ...(call.id ? { id: call.id } : {}),
            name: call.name,
            response: result,
          },
        });
      }
      if (signal?.aborted) return { reply: stoppedReply(textOut), toolTrace, aborted: true };
      contents.push({ role: 'user', parts: resultParts });
    }
    return { reply: '已达到最大工具调用轮次上限，请缩小范围或继续追问。', toolTrace };
  }

  function buildContextHintPrefix(contextHint) {
    if (!contextHint || typeof contextHint !== 'object') return '';
    const parts = [];
    if (contextHint.targetCloneId) parts.push(`目标=${contextHint.targetCloneId}`);
    if (contextHint.projectId) parts.push(`项目=${contextHint.projectId}`);
    if (contextHint.workspacePath) parts.push(`路径=${contextHint.workspacePath}`);
    if (contextHint.useWorktree) parts.push('useWorktree=true');
    return parts.length ? `[调度偏好: ${parts.join(', ')}]` : '';
  }

  async function sendMessage({
    text, channel = 'desktop', senderId = 'local', chatId = '',
    signal = null, onDelta = null, contextHint = null, sessionId = null, requestId = null,
  } = {}) {
    const clean = typeof text === 'string' ? text.trim() : '';
    if (!clean) throw new Error('消息不能为空。');
    const scope = channel === 'desktop' ? 'desktop' : 'remote';
    let targetSessionId = null;
    let desktopEntry = null;
    if (scope === 'desktop') {
      targetSessionId = resolveDesktopSession(sessionId);
      desktopEntry = desktopRequests.begin({ sessionId: targetSessionId, requestId, externalSignal: signal });
    }
    const reqId = desktopEntry ? desktopEntry.requestId : (requestId || `req-${crypto.randomUUID().slice(0, 8)}`);
    const ctx = { channel, scope, sessionId: targetSessionId, requestId: reqId, toolSeq: 0 };
    const thread = scope === 'desktop' ? 'desktop' : JSON.stringify([channel, senderId, chatId]);
    const effectiveSignal = desktopEntry ? desktopEntry.controller.signal : (signal || new AbortController().signal);
    let terminalSent = false;
    const finishRequest = (status, error = '') => {
      if (terminalSent || scope !== 'desktop') return;
      terminalSent = true;
      desktopRequests.finish(desktopEntry);
      emitChat(ctx, {
        type: 'request_end', status,
        ...(error ? { error: sanitizeText(error, 160) } : {}),
      });
    };

    try {
      const priorMessages = scope === 'desktop'
        ? historyStore.getDesktopMessages(targetSessionId)
        : historyStore.getRemoteThreadMessages(thread);
      historyStore.appendMessage({
        role: 'user',
        text: clean,
        channel,
        thread,
        requestId: reqId,
        ...(targetSessionId ? { sessionId: targetSessionId } : {}),
        timestamp: new Date().toISOString(),
      });
      if (desktopEntry) emitChat(ctx, { type: 'request_start', status: 'connecting' });

      if (clean.startsWith('/')) {
        const reply = await runSlashCommand(clean, botTools, scope);
        historyStore.appendMessage({
          role: 'assistant',
          text: reply,
          channel,
          thread,
          requestId: reqId,
          ...(targetSessionId ? { sessionId: targetSessionId } : {}),
          timestamp: new Date().toISOString(),
        });
        finishRequest('completed');
        return { reply, toolTrace: [], requestId: reqId, ...(targetSessionId ? { sessionId: targetSessionId } : {}) };
      }

      const conns = typeof listConnections === 'function' ? (listConnections() || []) : [];
      const connection = connectionState(conns);
      const activeConnId = connection.id;
      if (!activeConnId || typeof resolveConnection !== 'function' || typeof generateFn !== 'function') {
        const reply = connection.unavailable
          ? '当前选择的模型连接不可用，请重新选择后再发送。请在 Bot 模型菜单选择可用连接。'
          : '当前尚未配置主控 Bot 模型连接。请在 Bot 面板选择模型，或直接输入 /help 使用内置命令。';
        historyStore.appendMessage({
          role: 'assistant',
          text: reply,
          channel,
          thread,
          requestId: reqId,
          ...(targetSessionId ? { sessionId: targetSessionId } : {}),
          timestamp: new Date().toISOString(),
        });
        finishRequest('completed');
        return { reply, toolTrace: [], requestId: reqId, ...(targetSessionId ? { sessionId: targetSessionId } : {}) };
      }

      if (desktopEntry) desktopRequests.update(desktopEntry, { status: 'connecting' });
      const wrappedDelta = chunk => {
        if (effectiveSignal.aborted) return;
        if (typeof onDelta === 'function') { try { onDelta(chunk); } catch { /* ignore */ } }
        if (scope === 'desktop') {
          const partial = `${desktopEntry?.partial || ''}${chunk}`;
          if (desktopEntry) desktopRequests.update(desktopEntry, { partial, status: 'streaming', liveStep: null });
          emitChat(ctx, { type: 'stream_delta', delta: chunk }, { persist: false });
        }
      };

      const resolved = await resolveConnection(activeConnId, effectiveSignal);
      const hintPrefix = buildContextHintPrefix(contextHint);
      const modelInput = hintPrefix ? `${hintPrefix}\n${clean}` : clean;
      let memoryEntries = [];
      if (scope === 'desktop') {
        const session = historyStore.sessionInfo(targetSessionId);
        if (session) {
          memoryEntries = memoryService.contextEntries({
            scopeKind: session.mode === 'projectOnly' ? 'projectOnly' : (session.projectId ? 'project' : 'global'),
            projectId: session.projectId || null,
            includePersonal: session.mode !== 'projectOnly',
          });
        }
      }
      const result = await runToolRounds(
        resolved, modelInput, ctx, effectiveSignal, wrappedDelta, priorMessages, contextHint, desktopEntry, memoryEntries,
      );
      const trace = compactToolTrace(result.toolTrace);
      historyStore.appendMessage({
        role: 'assistant',
        text: result.reply,
        channel,
        thread,
        requestId: reqId,
        ...(targetSessionId ? { sessionId: targetSessionId } : {}),
        timestamp: new Date().toISOString(),
        ...(trace.length ? { toolTrace: trace } : {}),
      });
      finishRequest(result.aborted ? 'aborted' : 'completed');
      return { ...result, toolTrace: trace, requestId: reqId, ...(targetSessionId ? { sessionId: targetSessionId } : {}) };
    } catch (error) {
      if (scope === 'desktop' && isAbortError(error, effectiveSignal)) {
        const reply = stoppedReply('');
        historyStore.appendMessage({
          role: 'assistant',
          text: reply,
          channel,
          thread,
          requestId: reqId,
          ...(targetSessionId ? { sessionId: targetSessionId } : {}),
          timestamp: new Date().toISOString(),
        });
        finishRequest('aborted');
        return { reply, toolTrace: [], aborted: true, requestId: reqId, ...(targetSessionId ? { sessionId: targetSessionId } : {}) };
      }
      const safeError = sanitizeText(error?.message || String(error), 160) || '执行失败';
      finishRequest('error', safeError);
      throw error;
    } finally {
      desktopRequests.finish(desktopEntry);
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
          const key = `${target.cloneId}:${conv.id}`;
          const running = conv.runState === 'RUN_STATE_RUNNING' || conv.runState === 'RUN_STATE_CANCELLING';
          const prev = lastRunStates.get(key);
          lastRunStates.set(key, conv.runState);
          if (!running && conv.runState === 'RUN_STATE_IDLE' &&
              ['RUN_STATE_RUNNING', 'RUN_STATE_CANCELLING'].includes(prev)) {
            emitted.push(emitEvent({
              type: prev === 'RUN_STATE_CANCELLING' ? 'task_cancelled' : 'task_ended',
              cloneId: target.cloneId,
              cloneName: target.name,
              conversationId: conv.id,
              title: conv.title,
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
        const key = acct.email.toLowerCase();
        if (stamp - (rateAlerts.get(key) || 0) < QUOTA_ALERT_COOLDOWN_MS) continue;
        rateAlerts.set(key, stamp);
        emitted.push(emitEvent({
          type: 'quota_alert',
          email: acct.email,
          remainingPercent: acct.remainingPercent,
          cloneId: acct.leasedBy.cloneId,
          cloneLabel: acct.leasedBy.label,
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

  return {
    getState, setConfig, clearHistory, sendMessage, pollEvents, startMonitor, stopMonitor,
    abort, createSession, switchSession, deleteSession, dismissEvents,
    close: () => historyStore.close(),
    upgradeHistory: () => {
      assertIdle();
      const result = historyStore.upgradeHistory();
      if (result.ok) emitStateChanged();
      return { ...result, state: getState() };
    },
    historyPage: (sessionId, opts) => historyStore.messagesPage(sessionId, opts),
    searchHistory: opts => historyStore.searchMessages(opts),
    memoryList: opts => memoryService.list(opts || {}),
    memoryPrepare: input => memoryService.prepare(input || {}),
    memoryCommit: input => memoryService.commit(input || {}),
    memoryForget: input => memoryService.forgetFromUser(input || {}),
    contextPreview: ({ sessionId = null, draft = '', connectionId = null } = {}) => {
      const sid = sessionId || historyStore.getActiveSessionId();
      const session = historyStore.sessionInfo(sid);
      const connections = typeof listConnections === 'function' ? (listConnections() || []) : [];
      const conn = connections.find(item => item.id === (connectionId || activeConnectionId())) || null;
      const memoryEntries = session ? memoryService.contextEntries({
        scopeKind: session.mode === 'projectOnly' ? 'projectOnly' : (session.projectId ? 'project' : 'global'),
        projectId: session.projectId || null, includePersonal: session.mode !== 'projectOnly',
      }) : [];
      const budget = inputBudget(conn);
      const built = assembleMessageList({
        priorMessages: historyStore.getDesktopMessages(sid), currentText: String(draft || ''),
        memoryEntries, connection: conn,
        systemTokens: estimateTokens(SYSTEM_INSTRUCTION),
        toolsTokens: estimateTokens(botTools?.getDeclarations?.('desktop') || []),
      });
      return {
        sessionId: sid, scope: { mode: session?.mode || 'normal', projectId: session?.projectId || null, projectName: session?.projectName || null },
        ...built.stats, memoryEntries: memoryEntries.map(item => ({
          id: item.id, version: item.version, topicKey: item.topicKey, content: item.content, scopeKind: item.scopeKind,
        })), budget,
      };
    },
    getRecentEvents: () => events.slice(),
    onEvent: listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

module.exports = { createBotEngine, SYSTEM_INSTRUCTION, DEFAULT_CONFIG, compactToolTrace };
