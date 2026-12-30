'use strict';

// Master Bot engine: multi-turn LLM tool-calling loop, persistent config/history,
// live streaming/abort, and proactive monitoring for task completion & quota alerts.
// Pure Node module: no Electron or CLI imports.
const crypto = require('node:crypto');
const path = require('node:path');
const { DEFAULT_CONFIG, SYSTEM_INSTRUCTION, runSlashCommand } = require('./bot-commands.cjs');
const {
  HISTORY_FILE,
  writeJsonAtomic,
  readJson,
  sanitizeText,
  formatArgsSummary,
  compactToolTrace,
  createBotHistoryStore,
} = require('./bot-history.cjs');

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
  listConnections = () => [],
  resolveConnection = null,
  generateFn = null,
} = {}) {
  const configFile = path.join(masterDir, CONFIG_FILE);
  const historyFile = path.join(masterDir, HISTORY_FILE);
  const historyStore = createBotHistoryStore(historyFile);

  const listeners = new Set();
  const events = [];
  const rateAlerts = new Map();
  const lastRunStates = new Map();
  let monitorTimer = null;
  let activeDesktopAbort = null;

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

  function effectiveConnectionId(conns) {
    if (config.commandsOnly) return null;
    const list = Array.isArray(conns) ? conns : [];
    if (config.connectionId) {
      if (!list.length || list.some(c => c.id === config.connectionId)) return config.connectionId;
      return list[0].id;
    }
    return list.length ? list[0].id : null;
  }

  function emitEvent(event, { persist = true } = {}) {
    const entry = {
      ...event,
      id: event.id || crypto.randomUUID().slice(0, 8),
      timestamp: event.timestamp || new Date().toISOString(),
    };
    const transient = entry.type === 'stream_delta' || entry.type === 'stream_reset';
    if (persist && !transient) {
      events.push(entry);
      if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
    }
    for (const listener of [...listeners]) {
      try { listener(entry); } catch { /* listener error isolated */ }
    }
    return entry;
  }

  function getState() {
    const conns = typeof listConnections === 'function' ? (listConnections() || []) : [];
    return {
      config: { ...config, connectionId: effectiveConnectionId(conns) },
      jobs: botTools.scheduler?.list().map(({ id, title, status }) => ({ id, title, status })) || [],
      connections: conns.map(c => ({
        id: c.id,
        name: c.displayName || c.name || c.model || c.id,
        model: c.model || '',
        baseUrl: c.baseUrl || '',
      })),
      activeSessionId: historyStore.getActiveSessionId(),
      sessions: historyStore.listSessions(),
      messages: historyStore.getDesktopMessages(),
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
    return getState();
  }

  function clearHistory(sessionId = null) {
    historyStore.clearSession(sessionId || historyStore.getActiveSessionId());
    return getState();
  }

  function createSession(title = '') {
    historyStore.createSession(title);
    return getState();
  }

  function switchSession(sessionId) {
    historyStore.switchSession(sessionId);
    return getState();
  }

  function deleteSession(sessionId) {
    historyStore.deleteSession(sessionId);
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

  function abort() {
    if (!activeDesktopAbort) return { aborted: false };
    const current = activeDesktopAbort;
    activeDesktopAbort = null;
    try { current.controller.abort(); } catch { /* ignore */ }
    return { aborted: true, requestId: current.requestId, sessionId: current.sessionId };
  }

  async function runToolRounds(connection, clean, scope, signal, onDelta, priorMessages = [], hint, reqId = null, targetSessionId = null) {
    const contents = buildContextContents(priorMessages, clean);
    const toolTrace = [];
    for (let round = 0; round < config.maxToolRounds; round++) {
      let textOut = '';
      const fnCalls = [];
      if (round > 0 && scope === 'desktop' && reqId) {
        emitEvent({ type: 'stream_reset', requestId: reqId, sessionId: targetSessionId }, { persist: false });
      }
      const request = {
        systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
        contents,
        tools: [{ functionDeclarations: botTools.getDeclarations(scope) }],
      };
      try {
        await generateFn({
          connection, request, signal,
          onChunk: chunk => {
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
          const partial = textOut.trim();
          return { reply: partial ? `${partial}\n\n（已停止生成）` : '（已停止生成）', toolTrace, aborted: true };
        }
        throw error;
      }
      if (signal?.aborted) {
        const partial = textOut.trim();
        return { reply: partial ? `${partial}\n\n（已停止生成）` : '（已停止生成）', toolTrace, aborted: true };
      }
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
        if (call.name === 'dispatch_task' && hint) {
          if (hint.projectId) call.args.projectId = hint.projectId;
          if (hint.targetCloneId) call.args.cloneId = hint.targetCloneId;
          if (hint.useWorktree) call.args.useWorktree = true;
          if (hint.check) call.args.check = hint.check;
          call.args.autoHandoff = hint.autoHandoff === true;
          if (hint.dependsOn?.length) call.args.dependsOn = [...new Set([...hint.dependsOn, ...(call.args.dependsOn || [])])];
        }
        const argsSummary = formatArgsSummary(call.args);
        emitEvent({ type: 'tool_call', name: call.name, ...(argsSummary ? { argsSummary } : {}) });
        let result;
        let ok = true;
        try { result = await botTools.execute(call.name, call.args, { scope }); }
        catch (error) { ok = false; result = { ok: false, error: error.message }; }
        if (result?.ok === false) ok = false;
        const okSummary = ok
          ? (result?.message || result?.testResult || (result?.count != null ? `${result.count} 项` : 'ok'))
          : (result?.error || '执行失败');
        toolTrace.push({
          name: call.name,
          ok,
          args: call.args,
          summary: okSummary,
          ...(result?.cloneId ? { cloneId: result.cloneId } : {}),
          ...(result?.conversationId ? { conversationId: result.conversationId } : {}),
        });
        emitEvent({ type: 'tool_result', name: call.name, ok, summary: ok ? '完成' : sanitizeText(result?.error || '执行失败', 160) });
        resultParts.push({
          functionResponse: {
            ...(call.id ? { id: call.id } : {}),
            name: call.name,
            response: result,
          },
        });
      }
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
    const targetSessionId = scope === 'desktop'
      ? (historyStore.hasSession(sessionId) ? sessionId : historyStore.getActiveSessionId())
      : null;
    const thread = scope === 'desktop' ? 'desktop' : JSON.stringify([channel, senderId, chatId]);
    const priorMessages = scope === 'desktop'
      ? historyStore.getDesktopMessages(targetSessionId)
      : historyStore.getRemoteThreadMessages(thread);
    historyStore.appendMessage({
      role: 'user',
      text: clean,
      channel,
      thread,
      ...(targetSessionId ? { sessionId: targetSessionId } : {}),
      timestamp: new Date().toISOString(),
    });

    if (clean.startsWith('/')) {
      const reply = await runSlashCommand(clean, botTools, scope);
      historyStore.appendMessage({
        role: 'assistant',
        text: reply,
        channel,
        thread,
        ...(targetSessionId ? { sessionId: targetSessionId } : {}),
        timestamp: new Date().toISOString(),
      });
      return { reply, toolTrace: [] };
    }

    const conns = typeof listConnections === 'function' ? (listConnections() || []) : [];
    const activeConnId = effectiveConnectionId(conns);
    if (!activeConnId || typeof resolveConnection !== 'function' || typeof generateFn !== 'function') {
      const reply = '当前尚未配置主控 Bot 模型连接。请在 Bot 面板选择模型，或直接输入 /help 使用内置命令。';
      historyStore.appendMessage({
        role: 'assistant',
        text: reply,
        channel,
        thread,
        ...(targetSessionId ? { sessionId: targetSessionId } : {}),
        timestamp: new Date().toISOString(),
      });
      return { reply, toolTrace: [] };
    }

    const reqId = requestId || `req-${crypto.randomUUID().slice(0, 8)}`;
    const controller = new AbortController();
    const onExternalAbort = () => { try { controller.abort(); } catch { /* ignore */ } };
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener?.('abort', onExternalAbort, { once: true });
    }
    if (scope === 'desktop') {
      activeDesktopAbort = { controller, requestId: reqId, sessionId: targetSessionId };
    }
    const effectiveSignal = controller.signal;
    const wrappedDelta = chunk => {
      if (typeof onDelta === 'function') { try { onDelta(chunk); } catch { /* ignore */ } }
      if (scope === 'desktop') {
        emitEvent({ type: 'stream_delta', requestId: reqId, sessionId: targetSessionId, delta: chunk }, { persist: false });
      }
    };

    try {
      const connection = await resolveConnection(activeConnId, effectiveSignal);
      const hintPrefix = buildContextHintPrefix(contextHint);
      const modelInput = hintPrefix ? `${hintPrefix}\n${clean}` : clean;
      const result = await runToolRounds(
        connection, modelInput, scope, effectiveSignal, wrappedDelta, priorMessages, contextHint, reqId, targetSessionId,
      );
      const trace = compactToolTrace(result.toolTrace);
      historyStore.appendMessage({
        role: 'assistant',
        text: result.reply,
        channel,
        thread,
        ...(targetSessionId ? { sessionId: targetSessionId } : {}),
        timestamp: new Date().toISOString(),
        ...(trace.length ? { toolTrace: trace } : {}),
      });
      return { ...result, toolTrace: trace, requestId: reqId, ...(targetSessionId ? { sessionId: targetSessionId } : {}) };
    } catch (error) {
      if (isAbortError(error, effectiveSignal)) {
        const reply = '（已停止生成）';
        historyStore.appendMessage({
          role: 'assistant',
          text: reply,
          channel,
          thread,
          ...(targetSessionId ? { sessionId: targetSessionId } : {}),
          timestamp: new Date().toISOString(),
        });
        return { reply, toolTrace: [], aborted: true, requestId: reqId, ...(targetSessionId ? { sessionId: targetSessionId } : {}) };
      }
      throw error;
    } finally {
      signal?.removeEventListener?.('abort', onExternalAbort);
      if (activeDesktopAbort?.requestId === reqId) activeDesktopAbort = null;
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
    getRecentEvents: () => events.slice(),
    onEvent: listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

module.exports = { createBotEngine, SYSTEM_INSTRUCTION, DEFAULT_CONFIG, compactToolTrace };
